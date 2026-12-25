use super::*;
#[cfg(test)]
#[path = "git_worktree_recovery_tests.rs"]
mod recovery_tests;
fn identity(path: &Path) -> ProjectsResult<String> {
    crate::fs::assert_physical_directory(path)?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x02000000);
    }
    let file = options.open(path)?;
    let signature = file_signature(&file)
        .ok_or_else(|| error("path_check_failed", "Directory identity could not be read."))?;
    let parts = signature.split(':').collect::<Vec<_>>();
    Ok(format!("{}:{}:{}", parts[0], parts[1], parts[6]))
}
fn ensure_same(path: &Path, expected: &str) -> ProjectsResult<()> {
    if identity(path)? != expected {
        return Err(error(
            "path_check_failed",
            "The checkout was replaced before cleanup.",
        ));
    }
    Ok(())
}
fn ensure_no_links(path: &Path) -> ProjectsResult<()> {
    crate::fs::assert_physical_directory(path)?;
    let mut links = vec![];
    reparse_points(path, path, &mut links)?;
    if !links.is_empty() {
        return Err(error(
            "path_check_failed",
            "The incomplete checkout contains links; cleanup was refused.",
        ));
    }
    Ok(())
}
/// Z2 (3 Dec 2026): on Windows, `git worktree remove` deletes every file it
/// can when another program holds one open, then drops the copy's
/// registration anyway: a half copy that can neither be removed nor made
/// again. Windows refuses to rename a folder while any program holds a file
/// or its working folder inside it, so a rename there and back tells whether
/// the copy is in use before anything is deleted.
pub(super) fn not_in_use(path: &Path) -> Result<(), (&'static str, String)> {
    let Some(parent) = path.parent() else { return Ok(()) };
    let probe = parent.join(format!(".checkout-in-use-{}", uuid::Uuid::new_v4()));
    if move_folder(path, &probe, 1).is_err() {
        return Err((
            "worktree_in_use",
            "A program still has a file or its working folder open inside this copy (an editor, a terminal or an agent). Close it and remove the copy again. Nothing was removed.".into(),
        ));
    }
    move_folder(&probe, path, 5).map_err(|e| {
        (
            "worktree_moved",
            format!(
                "While checking it, the copy was moved to {} and could not be put back ({e}). Move it back to {} and try again. Nothing was removed.",
                git_path(&probe),
                git_path(path)
            ),
        )
    })
}
/// Moves what an unfinished removal left at an owned copy's place into
/// `.resturi` beside it (kept, never deleted) and returns where it went.
/// Z2 (3 Dec 2026): what a removal Git could not finish leaves behind (its
/// Git file and registration gone, some files kept) used to block this
/// conversation's copy for good. It is moved aside, never deleted, and a
/// fresh copy is made on the same branch.
pub(super) fn set_aside_before_create(root: &Path, destination: Option<&Path>) -> Result<Option<PathBuf>, Value> {
    let failed = |e: ProjectsError| json!({"ok":false,"reason":e.code,"message":e.message});
    if let Some(path) = destination {
        if let Some(receipt) = worktree_source::interrupted(path).map_err(failed)? {
            return set_aside_interrupted(root, path, &receipt).map_err(failed);
        }
    }
    match destination.filter(|p| p.exists() && !p.join(".git").exists() && !registered_worktree(root, p)) {
        Some(path) => set_aside_leftover(path)
            .map(Some)
            .map_err(|(reason, message)| json!({"ok":false,"reason":reason,"message":message})),
        None => Ok(None),
    }
}

/// The app closed while Git was making this copy. No agent started in it, but
/// its half registration refused every later creation. What it holds is moved
/// aside, then Git's record of it and the branch it had just made are dropped.
fn set_aside_interrupted(root: &Path, path: &Path, receipt: &Value) -> ProjectsResult<Option<PathBuf>> {
    let common = root.join(run(root, &["rev-parse", "--git-common-dir"])?.trim()).canonicalize()?;
    let administration = administration_naming(&common, path)?;
    // An empty folder holds nothing to keep.
    let kept = if !path.try_exists()? || std::fs::remove_dir(path).is_ok() {
        None
    } else {
        Some(set_aside_leftover(path).map_err(|(reason, message)| error(reason, &message))?)
    };
    let made = &receipt["branch"];
    let name = made["name"].as_str().filter(|name| named(name));
    let commit = made["commit"].as_str().filter(|_| name.is_some());
    forget_records(root, administration, name.unwrap_or_default(), commit, commit.is_some())?;
    Ok(kept)
}

/// Git's own record of the checkout at `path`, also when Git stopped before
/// it wrote the checkout's pointer.
fn administration_naming(common: &Path, path: &Path) -> ProjectsResult<Option<(PathBuf, String)>> {
    let records = common.join("worktrees");
    if !records.try_exists()? { return Ok(None); }
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else { return Ok(None) };
    // Git writes the resolved path; the copy itself may be gone already.
    let marker = comparable(&parent.canonicalize()?.join(name).join(".git"));
    for entry in std::fs::read_dir(records)? {
        let admin = entry?.path();
        let Ok(backlink) = std::fs::read_to_string(admin.join("gitdir")) else { continue };
        if comparable(Path::new(backlink.trim_end_matches(['\r', '\n']))) == marker {
            let identity = identity(&admin)?;
            return Ok(Some((admin, identity)));
        }
    }
    Ok(None)
}

/// Says where the leftover went, on the copy made in its place.
pub(super) fn note_set_aside(mut made: Value, set_aside: Option<PathBuf>) -> Value {
    if let (Some(kept), Some(result)) = (set_aside, made.as_object_mut()) {
        result.insert("leftoverMovedTo".into(), json!(git_path(&kept)));
    }
    made
}

/// Whether an ignored entry of `git status` is something a tool makes again:
/// installed packages, build output, caches. A copy is not kept for these.
/// Anything else Git ignores (`.env`, local data) exists nowhere else.
pub(super) fn made_again(entry: &str) -> bool {
    use codevalanche_index_core::generated_dir::{GENERATED_DIRECTORY_NAMES, ROOT_ONLY_GENERATED_DIRECTORY_NAMES};
    const FILES: [&str; 6] = [".ds_store", "thumbs.db", "desktop.ini", ".eslintcache", ".stylelintcache", "next-env.d.ts"];
    let entry = entry.trim_matches('"').to_lowercase();
    let (folders, file) = entry.rsplit_once('/').unwrap_or(("", &entry));
    // The app's own folder may hold a conversation, and a repository is work.
    folders.split('/').any(|name| {
        ![".creator", ".git"].contains(&name)
            && (GENERATED_DIRECTORY_NAMES.contains(&name) || ROOT_ONLY_GENERATED_DIRECTORY_NAMES.contains(&name))
    }) || FILES.contains(&file) || file.ends_with(".pyc") || file.ends_with(".tsbuildinfo")
}

/// Whether a repository is kept with the copy or checked out in it.
pub(super) fn holds_repository(path: &Path) -> ProjectsResult<bool> {
    let own = super::run(path, &["rev-parse", "--absolute-git-dir"])?;
    if std::fs::symlink_metadata(Path::new(own.trim_end_matches(['\r', '\n'])).join("modules")).is_ok() {
        return Ok(true);
    }
    let links = super::execute_index_request(path, &super::output::INDEX, None, false, None, std::time::Duration::from_secs(30), super::Keep::Links)?;
    Ok(String::from_utf8_lossy(&links).split('\0').any(|entry| {
        entry.split_once('\t').is_some_and(|(head, name)| {
            head.starts_with("160000 ") && std::fs::symlink_metadata(path.join(name).join(".git")).is_ok()
        })
    }))
}

/// Git dropped the registration but could not delete every file: say so,
/// instead of a plain failure that suggests the copy is intact.
pub(super) fn removal_failed(root: &Path, path: &Path, canonical_target: &str, message: String) -> Value {
    if path.exists() && !registered_worktree(root, path) {
        return json!({
            "ok":false,"reason":"worktree_partially_removed","worktreePath":canonical_target,
            "message":format!("Git removed this copy's registration but some files stayed at {canonical_target}: {message}")
        });
    }
    json!({"ok":false,"reason":"git_failed","message":message})
}

pub(super) fn set_aside_leftover(path: &Path) -> Result<PathBuf, (&'static str, String)> {
    let busy = || {
        (
            "worktree_in_use",
            format!(
                "Files from an earlier copy are still at {} and a program holds one of them open. Close it and try again. Nothing was changed.",
                git_path(path)
            ),
        )
    };
    crate::fs::assert_physical_directory(path).map_err(|_| busy())?;
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else { return Err(busy()) };
    let kept = parent.join(".resturi");
    std::fs::create_dir_all(&kept).map_err(|_| busy())?;
    let kept = kept.join(format!("{}-{}", name.to_string_lossy(), &uuid::Uuid::new_v4().simple().to_string()[..8]));
    move_folder(path, &kept, 5).map_err(|_| busy())?;
    Ok(kept)
}
pub(super) fn physical_file(path: &Path) -> ProjectsResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| error("path_check_failed", "The Git pointer has no parent."))?;
    crate::fs::assert_physical_directory(parent)?;
    let m = std::fs::symlink_metadata(path)?;
    let linked = codevalanche_platform::paths::is_link_or_reparse(&m);
    if linked || !m.is_file() {
        return Err(error(
            "path_check_failed",
            "The checkout's Git pointer is not a physical file.",
        ));
    }
    Ok(())
}
/// The name every cleanup quarantine of one copy starts with, so a later
/// creation of that same copy finds what an earlier cleanup left.
fn quarantine_prefix(path: &Path) -> String {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    format!(".checkout-cleanup-{}-", &sha256(name)[..12])
}
/// Astra's audit (4 Dec): a folder's name and shape are no proof the app made
/// it. Each folder a failed creation had to leave behind is recorded here, in
/// the repository's own Git folder, with the identity it had when the app
/// set it aside; only a folder that still has that identity is ever removed.
fn ledger(common: &Path) -> PathBuf {
    common.join("codevalanche-cleanup-leftovers.json")
}
fn read_ledger(common: &Path) -> ProjectsResult<Vec<Value>> {
    let path = ledger(common);
    if !path.try_exists()? { return Ok(Vec::new()); }
    physical_file(&path)?;
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

fn cleanup_lock(common: &Path) -> ProjectsResult<std::fs::File> {
    let path = common.join("codevalanche-cleanup-leftovers.lock");
    if path.try_exists()? { physical_file(&path)?; }
    let lock = codevalanche_fs_journal::atomic::open_lock_file(&path)?;
    lock.try_lock().map_err(std::io::Error::other)?;
    Ok(lock)
}

// The caller holds the repository lock across the intent, the move and Git's update.
fn set_leftover(common: &Path, leftover: &Path, row: Option<Value>) -> ProjectsResult<()> {
    let mut rows = read_ledger(common)?;
    rows.retain(|r| r["path"].as_str().map(Path::new) != Some(leftover));
    rows.extend(row);
    codevalanche_fs_journal::atomic::replace_file(&ledger(common), &serde_json::to_vec(&rows)?)
        .map_err(std::io::Error::other)?;
    Ok(())
}

#[doc(hidden)]
pub static STOP_CLEANUP_AFTER_MOVE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

fn directory_identity(path: &Path) -> ProjectsResult<Option<String>> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => identity(path).map(Some),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn recorded_admin(common: &Path, row: &Value) -> ProjectsResult<Option<(PathBuf, String)>> {
    let admin = &row["admin"];
    if admin.is_null() { return Ok(None); }
    let invalid = || error("path_check_failed", "The cleanup administration could not be verified.");
    let path = Path::new(admin["path"].as_str().ok_or_else(invalid)?);
    if path.parent() != Some(common.join("worktrees").as_path()) { return Err(invalid()); }
    let expected = admin["identity"].as_str().ok_or_else(invalid)?;
    match directory_identity(path)? {
        None => Ok(None),
        Some(actual) if actual == expected => Ok(Some((path.into(), actual))),
        Some(_) => Err(invalid()),
    }
}

fn cleanup_name_matches(source: &Path, quarantine: &Path) -> bool {
    source.parent() == quarantine.parent() && quarantine.file_name().and_then(|n| n.to_str())
        .and_then(|name| name.strip_prefix(&quarantine_prefix(source)))
        .is_some_and(|suffix| suffix.len() == 32 && uuid::Uuid::parse_str(suffix).is_ok())
}

/// An existing Git marker must still refer to the administration captured
/// for this failed creation. An independently initialized or reassigned repo stays intact.
fn recorded_marker(path: &Path, row: &Value) -> ProjectsResult<bool> {
    let marker = path.join(".git");
    match std::fs::symlink_metadata(&marker) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(e) => return Err(e.into()),
        Ok(meta) if !meta.is_file() => return Ok(false),
        Ok(_) => {}
    }
    physical_file(&marker)?;
    let Some(expected) = row["admin"]["path"].as_str() else { return Ok(false) };
    let pointer = std::fs::read_to_string(&marker)?;
    let Some(raw) = pointer.trim_end_matches(['\r', '\n']).strip_prefix("gitdir: ") else { return Ok(false) };
    let admin = path.join(raw);
    let resolved = admin.canonicalize().unwrap_or(admin);
    Ok(comparable(&resolved) == comparable(Path::new(expected)))
}

/// Returns true once the recorded object was removed or a different object has replaced it.
/// A temporary inability to inspect or remove it leaves the receipt for another retry.
fn remove_recorded_directory(root: &Path, path: &Path, expected: &str, row: &Value) -> ProjectsResult<bool> {
    let Some(current) = directory_identity(path)? else { return Ok(true) };
    if current != expected { return Ok(true); }
    if !recorded_marker(path, row)? || registered_worktree(root, path) || ensure_no_links(path).is_err() { return Ok(false); }
    ensure_same(path, expected)?;
    Ok(std::fs::remove_dir_all(path).is_ok())
}

fn recover_cleanup(root: &Path, common: &Path, parent: &Path, requested: Option<&Path>, repo_id: &str, mut row: Value) -> ProjectsResult<()> {
    let Some(quarantine) = row["path"].as_str().map(PathBuf::from) else { return Ok(()) };
    if quarantine.parent() != Some(parent) { return Ok(()); }
    let bound = row["repositoryIdentity"].as_str();
    if bound.is_some_and(|id| id != repo_id) { return Ok(()); }
    let source = row["source"].as_str().map(Path::new).or(requested).map(Path::to_owned);
    let name = quarantine.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let Some((digest, suffix)) = name.strip_prefix(".checkout-cleanup-").and_then(|n| n.split_once('-')) else { return Ok(()) };
    if digest.len() != 12 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) || suffix.len() != 32
        || uuid::Uuid::parse_str(suffix).is_err() { return Ok(()); }
    if source.as_ref().is_some_and(|s| !cleanup_name_matches(s, &quarantine)) { return Ok(()); }
    let pending = row["recordsPending"] == true;
    if !pending && !requested.is_some_and(|s| cleanup_name_matches(s, &quarantine)) { return Ok(()); }
    // Older rows lack the common directory ID. Accept them only inside this
    // repository's own copy area or with administration verified in this repository.
    if bound.is_none() {
        let local = parent.canonicalize()?.starts_with(root.canonicalize()?);
        if !(local || (pending && recorded_admin(common, &row)?.is_some())) { return Ok(()); }
    }
    let Some(expected) = row["identity"].as_str().map(str::to_owned) else { return Ok(()) };
    if pending {
        let admin = recorded_admin(common, &row)?;
        match directory_identity(&quarantine)? {
            Some(actual) if actual != expected => return Ok(()),
            None => {
                // Old receipts did not name the source. Without that name the move cannot be resumed safely.
                let Some(source) = source.as_deref() else { return Ok(()) };
                if directory_identity(source)?.as_deref() != Some(&expected) || !recorded_marker(source, &row)? { return Ok(()); }
                ensure_no_links(source)?;
                move_folder(source, &quarantine, 5)?;
                ensure_same(&quarantine, &expected)?;
            }
            Some(_) => {}
        }
        if !recorded_marker(&quarantine, &row)? || registered_worktree(root, &quarantine) { return Ok(()); }
        let branch = row["branch"].as_str().filter(|branch| named(branch))
            .ok_or_else(|| error("path_check_failed", "The cleanup branch could not be verified."))?;
        let initial = row["initial"].as_str();
        forget_records(root, admin, branch, initial, initial.is_some())?;
        row["recordsPending"] = json!(false);
        set_leftover(common, &quarantine, Some(row.clone()))?;
    }
    if remove_recorded_directory(root, &quarantine, &expected, &row)? {
        set_leftover(common, &quarantine, None)?;
    }
    Ok(())
}

fn recover_cleanups(root: &Path, common: &Path, parent: &Path, requested: Option<&Path>) -> ProjectsResult<()> {
    if !ledger(common).try_exists()? { return Ok(()); }
    let _lock = cleanup_lock(common)?;
    let repo_id = identity(common)?;
    for row in read_ledger(common)? {
        if requested.is_some() || row["recordsPending"] == true {
            recover_cleanup(root, common, parent, requested, &repo_id, row)?;
        }
    }
    Ok(())
}

/// Recover before choosing a branch name. Only the current copy area belongs to this request.
pub(super) fn finish_interrupted_cleanups(root: &Path, place: &Path) -> ProjectsResult<()> {
    let common_raw = run(root, &["rev-parse", "--git-common-dir"])?;
    let common = root.join(common_raw.trim()).canonicalize()?;
    crate::fs::assert_physical_directory(&common)?;
    recover_cleanups(root, &common, &place.join(".creator-worktrees"), None)
}
/// The one place this module moves a folder. Another program may hold a
/// file of a checkout for a moment just after Git wrote it; Windows then
/// refuses the move, so it is tried up to `attempts` times.
fn move_folder(from: &Path, to: &Path, attempts: u64) -> std::io::Result<()> {
    let mut attempt = 1;
    loop {
        match codevalanche_fs_journal::atomic::move_entry(from, to) {
            Err(_) if attempt < attempts && from.exists() && !to.exists() => {
                std::thread::sleep(Duration::from_millis(100 * attempt));
                attempt += 1;
            }
            done => return done,
        }
    }
}
/// Undoes a failed `git worktree add`: only what the app just created.
/// `Ok(Some(folder))` names the incomplete checkout's files that could not
/// all be removed; Git's records and the new branch are cleaned up anyway.
fn compensate(
    root: &Path,
    path: &Path,
    owned: &str,
    common: &Path,
    branch: &str,
    initial: Option<&str>,
    branch_absent: bool,
) -> ProjectsResult<Option<PathBuf>> {
    let mut administration = None;
    let _lock = cleanup_lock(common)?;
    if path.exists() {
        ensure_same(path, owned)?;
        let marker = path.join(".git");
        if marker.exists() {
            physical_file(&marker)?;
            let pointer = std::fs::read_to_string(&marker)?;
            let raw = pointer
                .strip_prefix("gitdir: ")
                .ok_or_else(|| {
                    error(
                        "path_check_failed",
                        "The checkout's Git pointer could not be verified.",
                    )
                })?
                .trim_end_matches(['\r', '\n']);
            let target = path.join(raw).canonicalize()?;
            let parent = common.join("worktrees").canonicalize()?;
            crate::fs::assert_physical_directory(&parent)?;
            if comparable(target.parent().unwrap_or(&target)) != comparable(&parent) {
                return Err(error(
                    "path_check_failed",
                    "The checkout's Git pointer is outside its administration parent.",
                ));
            }
            let admin_identity = identity(&target)?;
            let backlink = std::fs::read_to_string(target.join("gitdir"))?;
            if comparable(Path::new(backlink.trim_end_matches(['\r', '\n']))) != comparable(&marker)
            {
                return Err(error(
                    "path_check_failed",
                    "The administration receipt names a different checkout.",
                ));
            }
            administration = Some((target, admin_identity));
        }
        ensure_no_links(path)?;
        ensure_same(path, owned)?;
        let quarantine = path.parent().unwrap().join(format!(
            "{}{}",
            quarantine_prefix(path),
            uuid::Uuid::new_v4().simple()
        ));
        // Astra's re-check (4 Dec): recorded BEFORE the move, with what Git
        // still holds, so a crash between the two leaves nothing the next
        // creation cannot recognize and finish. A refused write stops here.
        let mut row = json!({
            "path": quarantine,
            "source": path,
            "repositoryIdentity": identity(common)?,
            "identity": owned,
            "branch": branch,
            "initial": if branch_absent { initial } else { None },
            "admin": administration.as_ref().map(|(admin, id)| json!({"path": admin, "identity": id})),
            "recordsPending": true,
        });
        set_leftover(common, &quarantine, Some(row.clone()))?;
        if let Err(moved) = move_folder(path, &quarantine, 5) {
            let _ = set_leftover(common, &quarantine, None);
            return Err(moved.into());
        }
        if STOP_CLEANUP_AFTER_MOVE.lock().is_ok_and(|stop| stop.as_deref() == Some(branch)) {
            return Err(error("path_check_failed", "Stopped right after the move (test)."));
        }
        if identity(&quarantine)? != owned {
            let _ = codevalanche_fs_journal::atomic::move_entry(&quarantine, path);
            let _ = set_leftover(common, &quarantine, None);
            return Err(error(
                "path_check_failed",
                "The checkout was replaced while cleanup was reserving it.",
            ));
        }
        ensure_no_links(&quarantine)?;
        // Keep the directory as the ownership witness until Git's work is recorded.
        forget_records(root, administration, branch, initial, branch_absent)?;
        row["recordsPending"] = json!(false);
        set_leftover(common, &quarantine, Some(row.clone()))?;
        if !remove_recorded_directory(root, &quarantine, owned, &row)? {
            return Ok(Some(quarantine));
        }
        set_leftover(common, &quarantine, None)?;
    } else {
        forget_records(root, administration, branch, initial, branch_absent)?;
    }
    Ok(None)
}
/// Git's administration folder of the failed checkout and the branch the
/// failed `git worktree add` made.
fn forget_records(
    root: &Path,
    administration: Option<(PathBuf, String)>,
    branch: &str,
    initial: Option<&str>,
    branch_absent: bool,
) -> ProjectsResult<()> {
    if let Some((admin, expected)) = administration {
        ensure_same(&admin, &expected)?;
        ensure_no_links(&admin)?;
        std::fs::remove_dir_all(admin)?;
    }
    if branch_absent {
        if let Some(initial) = initial {
            let reference = format!("refs/heads/{branch}");
            if let Ok(current) = run(
                root,
                &["rev-parse", "--verify", "--end-of-options", &reference],
            ) {
                let listed = run(root, &["worktree", "list", "--porcelain", "-z"])?;
                if current.trim() == initial
                    && !listed
                        .split('\0')
                        .any(|r| r == format!("branch {reference}"))
                {
                    if run(root, &["symbolic-ref", "-q", &reference]).is_ok() {
                        return Err(error(
                            "path_check_failed",
                            "The owned branch became a symbolic reference; it was preserved.",
                        ));
                    }
                    run(root, &["update-ref", "-d", &reference, initial])?;
                }
            }
        }
    }
    Ok(())
}
pub(super) fn reserve_and_add(
    root: &Path,
    path: &Path,
    branch: &str,
    create: bool,
    start: &str,
    model: &Value,
    native_checkout: bool,
    source: Option<&worktree_source::Snapshot>,
) -> ProjectsResult<Value> {
    let target = git_path(path);
    let common_raw = run(root, &["rev-parse", "--git-common-dir"])?;
    let common = root.join(common_raw.trim()).canonicalize()?;
    crate::fs::assert_physical_directory(&common)?;
    // A worktree path always has a parent folder; a root has no cleanups to recover.
    if let (false, Some(parent)) = (native_checkout, path.parent()) {
        recover_cleanups(root, &common, parent, Some(path))?;
    }
    let (initial, absent) = if create {
        let commit = match run(
            root,
            &[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("{start}^{{commit}}"),
            ],
        ) {
            Ok(c) => c.trim().to_string(),
            Err(_) => {
                return Ok(
                    json!({"ok":false,"reason":"git_failed","message":format!("Invalid reference: {start}. Choose an existing starting commit or branch.")}),
                )
            }
        };
        let absent = run(
            root,
            &[
                "rev-parse",
                "--verify",
                "--end-of-options",
                &format!("refs/heads/{branch}"),
            ],
        )
        .is_err()
            && !model["branches"]
                .as_array()
                .unwrap()
                .iter()
                .any(|b| b["shortName"] == branch);
        (Some(commit), absent)
    } else {
        (None, false)
    };
    if path.exists() {
        return Ok(
            json!({"ok":false,"reason":"git_failed","message":format!("A folder already exists at {target}. Nothing was created.")}),
        );
    }
    let parent = path.parent().unwrap();
    std::fs::create_dir_all(parent)?;
    crate::fs::assert_physical_directory(parent)?;
    std::fs::create_dir(path)?;
    let owned = identity(path)?;
    if source.is_some() {
        worktree_source::reserve(path, initial.as_deref().filter(|_| absent).map(|commit| (branch, commit)))?;
    }
    let args = if create {
        vec!["worktree", "add", "--quiet", "-b", branch, &target, start]
    } else {
        vec!["worktree", "add", "--quiet", &target, branch]
    };
    let _ = exclude_state(root);
    let outcome = if native_checkout { native_worktree_add(root, path, &args) }
        else { run_with_timeout(root, &args, Duration::from_secs(60)) };
    match outcome {
        Ok(_) => {
            let mut result = json!({"ok":true,"worktreePath":target,"reusedExisting":false});
            if let Some(source) = source {
                if let Err(error) = ensure_same(path, &owned)
                    .and_then(|_| source.apply(path))
                    .and_then(|_| worktree_source::finish(path, &source.provenance))
                {
                    let _ = worktree_source::preserve(path);
                    return Ok(json!({"ok":false,"reason":"worktree_preserved","worktreePath":target,"message":error.message}));
                }
                result["worktreeSource"] = source.provenance.clone();
            } else if native_checkout && worktree_source::interrupted(path)?.is_some() {
                // Made again on the branch a cut creation left. Its open receipt
                // would have the next start take this copy for the cut one.
                let commit = run(path, &["rev-parse", "HEAD"])?.trim().to_owned();
                let provenance = json!({
                    "mode": "commit", "repository": git_path(root), "branch": branch, "commit": commit,
                    "hasLocalChanges": false, "copiedPaths": 0, "index": "commit",
                });
                worktree_source::finish(path, &provenance)?;
                result["worktreeSource"] = provenance;
            }
            Ok(result)
        }
        Err(e) if native_checkout => {
            // A smudge/hook may already have produced valuable work. Keep all
            // files, Git metadata and the branch, including after an unknown exit.
            if source.is_some() || matches!(worktree_source::interrupted(path), Ok(Some(_))) {
                let _ = worktree_source::preserve(path);
            }
            Ok(json!({"ok":false,"reason":"worktree_preserved","worktreePath":target,"message":e.message}))
        }
        Err(e) => {
            let cleanup = compensate(
                root,
                path,
                &owned,
                &common,
                branch,
                initial.as_deref(),
                absent,
            );
            let (reason, suffix, leftover) = match cleanup {
                Ok(None) => ("git_failed", String::new(), None),
                Ok(Some(leftover)) => {
                    let leftover = git_path(&leftover);
                    (
                        "worktree_cleanup_failed",
                        format!(" Some files of the incomplete checkout could not be removed (another program may be holding them); they were left at {leftover}. Git's records and the new branch were cleaned up, and the folder is removed again the next time this copy is created."),
                        Some(leftover),
                    )
                }
                Err(error) => (
                    "worktree_cleanup_failed",
                    format!(" Cleanup needs attention for {target}: {}", error.message),
                    None,
                ),
            };
            let mut answer = json!({"ok":false,"reason":reason,"message":format!("{}{suffix}",e.message)});
            if let Some(leftover) = leftover {
                answer["cleanupLeftoverPath"] = json!(leftover);
            }
            Ok(answer)
        }
    }
}
