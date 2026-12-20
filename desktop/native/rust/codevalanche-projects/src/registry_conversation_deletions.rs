//! A workspace snapshot can predate a permanent deletion. Keep a second,
//! content-free record in the destination profile, scoped to this account
//! and workspace. Reconcile before handing metadata to any reader, including
//! archive sidecars and the journal's startup sweep. Never edit a backup.
use super::{disk, error, ProjectsContext, ProjectsResult};
use crate::files::lease::DirectoryLease;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

#[path = "registry_restored_attachments.rs"]
mod restored_attachments;
pub use restored_attachments::check_restored_attachments;

const LOCAL: &str = ".creator/archive-deletions.json";
const DIRECTORY: &str = "conversation-deletions-v1";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationDeletion {
    pub conversation_id: String,
    pub project_id: String,
    pub deleted_at: String,
    pub run_ids: Vec<String>,
}

fn record(ctx: &ProjectsContext, wid: &str) -> ProjectsResult<PathBuf> {
    let identity = serde_json::to_vec(&(&ctx.tenant_id, &ctx.owner_id, wid))?;
    Ok(ctx
        .profile_dir
        .join(DIRECTORY)
        .join(format!("{:x}.json", Sha256::digest(identity))))
}

fn read(path: &Path) -> ProjectsResult<Option<Vec<u8>>> {
    #[cfg(test)]
    READS.with(|count| count.set(count.get() + 1));
    match disk::read_verified(path) {
        Ok(data) => Ok(Some(data)),
        Err(e) if e.status == 404 => Ok(None),
        Err(e) => Err(e),
    }
}

fn parse(data: &[u8]) -> ProjectsResult<Vec<ConversationDeletion>> {
    let rows: Vec<ConversationDeletion> = serde_json::from_slice(data)?;
    if rows.iter().any(|r| {
        r.conversation_id.is_empty()
            || r.conversation_id.encode_utf16().count() > 96
            || chrono::DateTime::parse_from_rfc3339(&r.deleted_at).is_err()
    }) {
        return Err(error(
            500,
            "archive_deletions_invalid",
            "Invalid archive deletion record.",
        ));
    }
    Ok(rows)
}

fn lock(ctx: &ProjectsContext, root: &Path) -> ProjectsResult<DirectoryLease> {
    DirectoryLease::acquire(
        ctx,
        root,
        ".creator/archive-deletions.json.lock",
        "archive_deletion_lock_held",
    )
}

/// Under the existing deletion lease, read both files again. A simultaneous
/// delete from Archive must never publish an earlier list over the chat route.
fn publish(
    ctx: &ProjectsContext,
    root: &Path,
    profile: &Path,
    add: Option<ConversationDeletion>,
    current: impl FnOnce() -> bool,
) -> ProjectsResult<()> {
    let lease = lock(ctx, root)?;
    let local = disk::checked_path(root, LOCAL, true)?;
    let before = read(&local)?;
    let mut rows = parse(before.as_deref().unwrap_or(b"[]"))?;
    let saved = read(profile)?;
    let mut ids = rows
        .iter()
        .map(|r| r.conversation_id.clone())
        .collect::<BTreeSet<_>>();
    let existing = rows.len();
    for row in parse(saved.as_deref().unwrap_or(b"[]"))?
        .into_iter()
        .chain(add)
    {
        if ids.insert(row.conversation_id.clone()) {
            rows.push(row);
        }
    }
    let mut bytes = serde_json::to_vec_pretty(&rows)?;
    bytes.push(b'\n');
    if !current() {
        return Err(error(409, "changed", "Archive reservation changed."));
    }
    // Commit the profile record first. Even a crash before the workspace
    // write leaves enough information to complete it on the next open.
    if saved.as_deref() != Some(&bytes) {
        disk::write_atomic(profile, &bytes)?;
    }
    if rows.len() != existing {
        // Only the known fields may leave the workspace. On the local side
        // append to the original records so a newer writer's fields survive.
        if existing > 0 {
            let mut original: Vec<serde_json::Value> =
                serde_json::from_slice(before.as_deref().unwrap_or(b"[]"))?;
            for row in &rows[existing..] {
                original.push(serde_json::to_value(row)?);
            }
            bytes = serde_json::to_vec_pretty(&original)?;
            bytes.push(b'\n');
        }
        disk::write_atomic(&local, &bytes)?;
    }
    lease.finish()
}

/// Offline transfers must not reconcile by writing to the source profile.
/// Check the exact ledger that will travel, scoped to the same owner as a live read.
pub fn snapshot_deletion_ids(
    ctx: &ProjectsContext,
    wid: &str,
    staged: &[u8],
) -> ProjectsResult<BTreeSet<String>> {
    let ids = parse(staged)?
        .into_iter()
        .map(|row| row.conversation_id)
        .collect::<BTreeSet<_>>();
    if let Some(saved) = read(&record(ctx, wid)?)? {
        if parse(&saved)?.iter().any(|row| !ids.contains(&row.conversation_id)) {
            return Err(error(409, "archive_deletions_stale", "Stale workspace deletion record."));
        }
    }
    Ok(ids)
}

pub fn record_conversation_deletion(
    ctx: &ProjectsContext,
    root: &Path,
    wid: &str,
    row: ConversationDeletion,
    current: impl FnOnce() -> bool,
) -> ProjectsResult<()> {
    let profile = record(ctx, wid)?;
    prepare(ctx)?;
    publish(ctx, root, &profile, Some(row), current)
}

fn prepare(ctx: &ProjectsContext) -> ProjectsResult<()> {
    fs::create_dir_all(&ctx.profile_dir)?;
    let directory = disk::checked_path(&ctx.profile_dir, DIRECTORY, true)?;
    fs::create_dir_all(&directory)?;
    disk::assert_physical_directory(&directory)
}

/// No content in memory. An equal time and length do not establish file
/// identity after a restore. Use the same handle-based revision as projections.
/// If either revision is unavailable, compare the actual payloads instead.
type Revisions = (String, String);

fn revisions(profile: &Path, local: &Path) -> Option<Revisions> {
    Some((
        disk::verified_file_revision(profile).ok()??,
        disk::verified_file_revision(local).ok()??,
    ))
}

fn confirmed(profile: &Path, local: &Path, stamps: &Revisions, remember: bool) -> bool {
    use std::{
        collections::BTreeMap,
        sync::{LazyLock, Mutex},
    };
    type Witnesses = BTreeMap<(PathBuf, PathBuf), Revisions>;
    static CACHE: LazyLock<Mutex<Witnesses>> = LazyLock::new(Default::default);
    let Ok(mut cache) = CACHE.lock() else {
        return false;
    };
    let key = (profile.to_owned(), local.to_owned());
    if remember {
        if cache.len() >= 256 {
            cache.clear();
        }
        cache.insert(key, stamps.clone());
        return true;
    }
    cache.get(&key) == Some(stamps)
}

/// A read-only shortcut must never repair a ledger or trust just one copy.
/// Leave all comparisons and publications to the ordinary recovery pass.
pub(super) fn settled(ctx: &ProjectsContext, root: &Path, wid: &str) -> ProjectsResult<bool> {
    let profile = record(ctx, wid)?;
    let local = root.join(LOCAL);
    if !profile.try_exists()? {
        return Ok(!local.try_exists()?);
    }
    Ok(revisions(&profile, &local)
        .as_ref()
        .is_some_and(|pair| confirmed(&profile, &local, pair, false)))
}

pub(super) fn reconcile(ctx: &ProjectsContext, root: &Path, wid: &str) -> ProjectsResult<()> {
    let profile = record(ctx, wid)?;
    let local = root.join(LOCAL);
    if !profile.try_exists()? {
        // An older app wrote only the workspace ledger. Capture it on first
        // open, even if the user never deletes another conversation. Older
        // incomplete formats remain under the legacy reader's authority.
        if local.try_exists()? {
            if read(&local)?
                .as_deref()
                .and_then(|b| parse(b).ok())
                .is_some_and(|rows| !rows.is_empty())
            {
                prepare(ctx)?;
                publish(ctx, root, &profile, None, || true)?;
            }
        }
        return Ok(());
    }
    let before = revisions(&profile, &local);
    if before
        .as_ref()
        .is_some_and(|pair| confirmed(&profile, &local, pair, false))
    {
        return Ok(());
    }
    let Some(saved) = read(&profile)? else {
        return Ok(());
    };
    let current = read(&local)?;
    if current.as_deref() != Some(&saved) {
        let rows = parse(current.as_deref().unwrap_or(b"[]"))?;
        let ids = rows
            .iter()
            .map(|r| &r.conversation_id)
            .collect::<BTreeSet<_>>();
        let saved_rows = parse(&saved)?;
        if ids.len() != saved_rows.len()
            || !saved_rows.iter().all(|r| ids.contains(&r.conversation_id))
        {
            return publish(ctx, root, &profile, None, || true);
        }
    }
    if let Some(pair) = before {
        if revisions(&profile, &local).as_ref() == Some(&pair) {
            confirmed(&profile, &local, &pair, true);
        }
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    static READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
mod tests {
    use super::*;
    const WID: &str = "cws_fixture";

    fn fixture() -> (tempfile::TempDir, ProjectsContext, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let ctx = ProjectsContext {
            storage_root: dir.path().join("projects"),
            profile_dir: dir.path().join("profile"),
            home_dir: dir.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-12-11T22:00:00.000Z".into(),
            authorization: None,
        };
        let root = ctx.storage_root.join(WID);
        fs::create_dir_all(root.join(".creator")).unwrap();
        (dir, ctx, root)
    }

    fn row(id: &str) -> ConversationDeletion {
        ConversationDeletion {
            conversation_id: id.into(),
            project_id: WID.into(),
            deleted_at: "2026-12-11T22:00:00.000Z".into(),
            run_ids: vec![],
        }
    }

    #[test]
    fn reconcile_keeps_extra_workspace_fields_out_of_the_profile() {
        let (_dir, ctx, root) = fixture();
        let local = root.join(LOCAL);
        record_conversation_deletion(&ctx, &root, WID, row("new"), || true).unwrap();
        let mut old = serde_json::to_value(row("old")).unwrap();
        old["futureField"] = serde_json::json!({"note":"local-only"});
        fs::write(&local, serde_json::to_vec(&[&old]).unwrap()).unwrap();
        reconcile(&ctx, &root, WID).unwrap();

        let workspace: Vec<serde_json::Value> =
            serde_json::from_slice(&fs::read(&local).unwrap()).unwrap();
        assert_eq!(workspace[0], old);
        assert_eq!(workspace[1]["conversationId"], "new");
        let saved = fs::read_to_string(record(&ctx, WID).unwrap()).unwrap();
        assert!(!saved.contains("local-only"));
        assert_eq!(parse(saved.as_bytes()).unwrap().len(), 2);
    }

    #[test]
    fn legacy_deletion_seen_before_rollback_survives_without_hiding_another_projects_default() {
        let (_dir, ctx, root) = fixture();
        let local = root.join(LOCAL);
        fs::write(&local, serde_json::to_vec(&[row("default")]).unwrap()).unwrap();
        reconcile(&ctx, &root, WID).unwrap();
        fs::write(&local, "[]").unwrap();
        reconcile(&ctx, &root, "cws_other").unwrap();
        assert_eq!(fs::read(&local).unwrap(), b"[]");
        reconcile(&ctx, &root, WID).unwrap();
        assert_eq!(parse(&fs::read(&local).unwrap()).unwrap().len(), 1);
    }

    #[test]
    fn unchanged_ledgers_skip_payload_reads_but_detect_equal_length_replacement() {
        let (_dir, ctx, root) = fixture();
        let mut rows: Vec<_> = (0..4096).map(|i| row(&format!("deleted-{i:04}"))).collect();
        let bytes = serde_json::to_vec(&rows).unwrap();
        let profile = record(&ctx, WID).unwrap();
        fs::create_dir_all(profile.parent().unwrap()).unwrap();
        fs::write(&profile, &bytes).unwrap();
        fs::write(root.join(LOCAL), &bytes).unwrap();
        reconcile(&ctx, &root, WID).unwrap();
        READS.with(|count| count.set(0));
        let start = std::time::Instant::now();
        for _ in 0..50 {
            reconcile(&ctx, &root, WID).unwrap();
        }
        let reads = READS.with(|count| count.get());
        eprintln!(
            "50 reads / 4096 rows: {:?}, {reads} payload reads, {} bytes",
            start.elapsed(),
            reads * bytes.len()
        );
        rows[0] = row("another-0000");
        let replacement = serde_json::to_vec(&rows).unwrap();
        assert_eq!(bytes.len(), replacement.len());
        disk::write_atomic(&root.join(LOCAL), &replacement).unwrap();
        reconcile(&ctx, &root, WID).unwrap();
        assert_eq!(
            parse(&fs::read(root.join(LOCAL)).unwrap()).unwrap().len(),
            4097
        );
        assert_eq!(reads, 0);
    }
}
