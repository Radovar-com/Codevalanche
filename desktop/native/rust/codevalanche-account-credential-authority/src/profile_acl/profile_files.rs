//! Live #80, second half: the files in the profile root, the staging
//! directory their writers publish through, and each tenant's private folder.
//!
//! ## Why a file's own DACL does not last
//!
//! Every writer of these files publishes by rename: a temp file, then
//! `MoveFileEx` over the target. A rename keeps the SOURCE's descriptor, so an
//! owner-only DACL put on `claude-threads.json` is gone after the next save,
//! replaced by whatever the temp inherited where it was born — beside the
//! target, the profile root's entries, `CodexSandboxUsers:(RX)` included
//! (`tests::a_rename_brings_the_temps_entries_not_the_targets`).
//!
//! So the JS writers stage in `<profile>/.tmp-private`
//! (`durable-file-io.mjs`, `stagingDirectory`): a temp born there inherits
//! owner-only and keeps it through the rename. This module creates that
//! directory owner-only from its first instant — the JS side uses it only when
//! it is a real directory and never creates it — and removes what a crashed
//! writer left there: only the names that writer makes, and only an hour after
//! they were last written.
//!
//! `settings.json` stages there too (`codevalancheDesktopSettingsFileWriter.ts`,
//! the one writer every settings save goes through). The declared files are
//! made owner-only here when they are not: that covers the copies already on
//! disk and a file last written by a build from before.
//!
//! The tenant's UI state lives in `<tenant>/.creator-private`
//! (`studioUiStateStore.ts`). That folder is created owner-only in a tenant
//! that has projects or the old file, and made owner-only where the app
//! created it first. The old `<tenant>/studio-ui-state.json`, which the store
//! still reads until its next write, is made owner-only where it is and never
//! deleted: the person decides what is deleted.

use super::workspaces::{
    explicit_part, owner_only_dacl, real_directory, real_subdirectories, same_access, write_saved_descriptor,
    WORKSPACE_STORE,
};
use super::{current_user_sid, is_owner_only, parse_saved_descriptor, state_directory, win32, Ace, AclError, Descriptor};
use serde_json::{json, Value};
use std::fs;
use std::io;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// `PRIVATE_STAGING_DIRECTORY_NAME` in `durable-file-io.mjs`.
pub const STAGING: &str = ".tmp-private";
/// The profile-root files that carry conversations, history or settings, each
/// named as its writer names it (see `tests::every_name_is_the_one_its_writer_uses`).
pub const PRIVATE_PROFILE_FILES: &[&str] = &[
    "browser-downloads.json",
    "browser-history.json",
    "claude-threads.json",
    "codex-threads.json",
    "harness-choices.json",
    "settings.json",
];
/// Old copies of `settings.json` (`settings.json.bak-local-ai-20260705`):
/// made private where they are, never deleted.
const SETTINGS_BACKUP_PREFIX: &str = "settings.json.bak";
/// `STUDIO_TENANT_PRIVATE_DIRECTORY` in `studioUiStateStore.ts`.
pub const TENANT_PRIVATE: &str = ".creator-private";
/// Where builds before this one kept the tenant's UI state.
const LEGACY_TENANT_UI_STATE: &str = "studio-ui-state.json";
/// A project directory in a tenant (`WORKSPACE_DIRECTORY_PREFIX`).
const WORKSPACE_PREFIX: &str = "cws_";
/// A staged temp untouched this long belongs to a writer that is gone.
pub const STALE_AFTER: Duration = Duration::from_secs(60 * 60);
const REPARSE_POINT: u32 = 0x400;
const MAX_REPORTED_FAILURES: usize = 5;

/// `<target name>.tmp.<pid>.<uuid>`: the only name `durable-file-io.mjs`
/// gives a temp in the staging directory (`stagedTempPath`).
pub fn is_staging_temp_name(name: &str) -> bool {
    let Some((rest, uuid)) = name.rsplit_once('.') else {
        return false;
    };
    let Some((rest, pid)) = rest.rsplit_once('.') else {
        return false;
    };
    let Some(target) = rest.strip_suffix(".tmp") else {
        return false;
    };
    let groups: Vec<&str> = uuid.split('-').collect();
    !target.is_empty()
        && !pid.is_empty()
        && pid.bytes().all(|byte| byte.is_ascii_digit())
        && groups.len() == 5
        && groups
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(group, length)| group.len() == length && group.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// Owner-only in effect: at least one entry, and every entry an allow for the
/// owner. A file staged in `.tmp-private` reads `D:(A;ID;FA;;;owner)` and
/// needs nothing more; one written beside its target names the root's groups.
pub fn file_is_private(descriptor: &Descriptor, sid: &str) -> bool {
    let entries = descriptor.aces();
    !entries.is_empty()
        && entries
            .iter()
            .all(|ace| ace.kind.eq_ignore_ascii_case("A") && ace.sid.eq_ignore_ascii_case(sid))
}

fn owner_only_file_dacl(sid: &str) -> String {
    format!("D:P(A;;FA;;;{sid})")
}

fn saved_path(user_data: &Path, group: &str, name: &str) -> PathBuf {
    state_directory(user_data).join("profile-files").join(group).join(format!("{name}.acl"))
}

/// The declared files, plus every `settings.json.bak*` in the root. Sorted.
pub fn profile_files(user_data: &Path) -> Vec<String> {
    let mut names: Vec<String> = PRIVATE_PROFILE_FILES.iter().map(|name| (*name).to_owned()).collect();
    if let Ok(entries) = fs::read_dir(user_data) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // `file_type` does not follow a reparse point.
            if name.starts_with(SETTINGS_BACKUP_PREFIX) && entry.file_type().is_ok_and(|kind| kind.is_file()) {
                names.push(name);
            }
        }
    }
    names.sort();
    names
}

/// What happened to one file or folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    Created,
    Hardened,
    AlreadyPrivate,
    Absent,
}

fn exists(path: &Path) -> Result<bool, AclError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(AclError::ReadFailed),
    }
}

/// Creates `.tmp-private` owner-only when it is absent. Anything already at
/// that name is left to the declared-directory pass, which refuses a link.
pub fn ensure_staging(user_data: &Path, sid: &str) -> Result<Change, AclError> {
    let staging = user_data.join(STAGING);
    if !real_directory(user_data) || exists(&staging)? {
        return Ok(Change::Absent);
    }
    win32::create_directory_with_dacl(&staging, &owner_only_dacl(sid))?;
    if is_owner_only(&win32::read_dacl(&staging)?, sid) {
        Ok(Change::Created)
    } else {
        Err(AclError::VerifyFailed)
    }
}

/// Removes the staged temps a writer left behind: plain files with the
/// writer's temp name, untouched for [`STALE_AFTER`]. Nothing else, nothing
/// below, and nothing at all unless the staging directory is a real one.
pub fn remove_stale_temps(staging: &Path, now: SystemTime) -> usize {
    if !real_directory(staging) {
        return 0;
    }
    let Ok(entries) = fs::read_dir(staging) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        if !entry.file_name().to_str().is_some_and(is_staging_temp_name) {
            continue;
        }
        let Ok(metadata) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let stale = metadata
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age >= STALE_AFTER);
        if metadata.is_file()
            && metadata.file_attributes() & REPARSE_POINT == 0
            && stale
            && fs::remove_file(entry.path()).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

/// One declared root file: owner-only, protected, proved. A previous DACL
/// with entries of its own is saved first, once, for the restore.
pub fn harden_file(user_data: &Path, name: &str, sid: &str) -> Result<Change, AclError> {
    harden_file_at(&user_data.join(name), &saved_path(user_data, "root", name), sid)
}

/// A tenant's pre-#80 `studio-ui-state.json`, which the store still reads
/// until its next write lands in `.creator-private`: owner-only where it is,
/// never moved and never deleted. Nothing writes it again, so this lasts.
pub fn harden_old_tenant_file(user_data: &Path, tenant: &str, tenant_path: &Path, sid: &str) -> Result<Change, AclError> {
    harden_file_at(&tenant_path.join(LEGACY_TENANT_UI_STATE), &saved_path(user_data, "tenant-files", tenant), sid)
}

fn harden_file_at(path: &Path, saved: &Path, sid: &str) -> Result<Change, AclError> {
    if !exists(path)? {
        return Ok(Change::Absent);
    }
    let current = win32::read_file_dacl(path)?;
    if file_is_private(&current, sid) {
        return Ok(Change::AlreadyPrivate);
    }
    if (current.protected() || !current.aces().iter().all(Ace::inherited)) && !saved.exists() {
        write_saved_descriptor(saved, path, &current)?;
    }
    win32::write_file_dacl(path, &owner_only_file_dacl(sid))?;
    if file_is_private(&win32::read_file_dacl(path)?, sid) {
        Ok(Change::Hardened)
    } else {
        Err(AclError::VerifyFailed)
    }
}

/// `<store>/<tenant>/.creator-private` for every real tenant directory, and
/// whether the tenant needs one: it has projects, or the old UI-state file.
pub fn tenant_folders(user_data: &Path) -> Vec<(String, PathBuf, bool)> {
    let store = user_data.join(WORKSPACE_STORE);
    if !real_directory(&store) {
        return Vec::new();
    }
    real_subdirectories(&store)
        .into_iter()
        .map(|(tenant, tenant_path)| {
            let wanted = fs::symlink_metadata(tenant_path.join(LEGACY_TENANT_UI_STATE)).is_ok_and(|kind| kind.is_file())
                || real_subdirectories(&tenant_path).iter().any(|(name, _)| name.starts_with(WORKSPACE_PREFIX));
            (tenant, tenant_path.join(TENANT_PRIVATE), wanted)
        })
        .collect()
}

/// One tenant's private folder: created owner-only where wanted and absent,
/// made owner-only where it exists. A link at that name is refused.
pub fn harden_tenant_folder(user_data: &Path, tenant: &str, path: &Path, wanted: bool, sid: &str) -> Result<Change, AclError> {
    if !exists(path)? {
        if !wanted {
            return Ok(Change::Absent);
        }
        win32::create_directory_with_dacl(path, &owner_only_dacl(sid))?;
        return if is_owner_only(&win32::read_dacl(path)?, sid) { Ok(Change::Created) } else { Err(AclError::VerifyFailed) };
    }
    let current = win32::read_dacl(path)?;
    if is_owner_only(&current, sid) {
        return Ok(Change::AlreadyPrivate);
    }
    if current.protected() || !current.aces().iter().all(Ace::inherited) {
        let saved = saved_path(user_data, "tenants", tenant);
        if !saved.exists() {
            write_saved_descriptor(&saved, path, &current)?;
        }
    }
    win32::write_dacl(path, &owner_only_dacl(sid))?;
    if is_owner_only(&win32::read_dacl(path)?, sid) {
        Ok(Change::Hardened)
    } else {
        Err(AclError::VerifyFailed)
    }
}

/// The counts the shell logs (`profileFiles`), and at most a few failures.
#[derive(Debug, Default)]
pub struct FilesReport {
    pub staging_created: bool,
    pub stale_temps_removed: usize,
    pub files_hardened: usize,
    pub files_already_private: usize,
    pub tenant_folders_created: usize,
    pub tenant_folders_hardened: usize,
    pub tenant_folders_already_private: usize,
    pub old_tenant_files_hardened: usize,
    pub old_tenant_files_already_private: usize,
    pub failures: Vec<(String, &'static str)>,
}

impl FilesReport {
    pub fn all_private(&self) -> bool {
        self.failures.is_empty()
    }

    pub fn to_json(&self) -> Value {
        json!({
            "stagingCreated": self.staging_created,
            "staleTempsRemoved": self.stale_temps_removed,
            "filesHardened": self.files_hardened,
            "filesAlreadyPrivate": self.files_already_private,
            "tenantFoldersCreated": self.tenant_folders_created,
            "tenantFoldersHardened": self.tenant_folders_hardened,
            "tenantFoldersAlreadyPrivate": self.tenant_folders_already_private,
            "oldTenantFilesHardened": self.old_tenant_files_hardened,
            "oldTenantFilesAlreadyPrivate": self.old_tenant_files_already_private,
            "failed": self.failures.len(),
            "failures": failure_list(&self.failures),
        })
    }
}

fn failure_list(failures: &[(String, &'static str)]) -> Vec<Value> {
    failures
        .iter()
        .take(MAX_REPORTED_FAILURES)
        .map(|(path, error)| json!({ "path": path, "error": error }))
        .collect()
}

/// The sweep's part after the declared directories: `staging` is what
/// [`ensure_staging`] answered before them.
pub fn harden_all(
    user_data: &Path,
    sid: &Result<String, AclError>,
    staging: Result<Change, AclError>,
    now: SystemTime,
) -> FilesReport {
    let mut report = FilesReport::default();
    match staging {
        Ok(change) => report.staging_created = change == Change::Created,
        Err(error) => report.failures.push((STAGING.to_owned(), error.code())),
    }
    report.stale_temps_removed = remove_stale_temps(&user_data.join(STAGING), now);
    let sid = match sid {
        Ok(sid) => sid.as_str(),
        Err(error) => {
            report.failures.push(("profile files".to_owned(), error.code()));
            return report;
        }
    };
    for name in profile_files(user_data) {
        match harden_file(user_data, &name, sid) {
            Ok(Change::Hardened) => report.files_hardened += 1,
            Ok(Change::AlreadyPrivate) => report.files_already_private += 1,
            Ok(_) => {}
            Err(error) => report.failures.push((name, error.code())),
        }
    }
    for (tenant, path, wanted) in tenant_folders(user_data) {
        match harden_tenant_folder(user_data, &tenant, &path, wanted, sid) {
            Ok(Change::Created) => report.tenant_folders_created += 1,
            Ok(Change::Hardened) => report.tenant_folders_hardened += 1,
            Ok(Change::AlreadyPrivate) => report.tenant_folders_already_private += 1,
            Ok(Change::Absent) => {}
            Err(error) => report.failures.push((format!("{WORKSPACE_STORE}/{tenant}/{TENANT_PRIVATE}"), error.code())),
        }
        let tenant_path = path.parent().unwrap_or(&path);
        match harden_old_tenant_file(user_data, &tenant, tenant_path, sid) {
            Ok(Change::Hardened) => report.old_tenant_files_hardened += 1,
            Ok(Change::AlreadyPrivate) => report.old_tenant_files_already_private += 1,
            Ok(_) => {}
            Err(error) => report.failures.push((format!("{WORKSPACE_STORE}/{tenant}/{LEGACY_TENANT_UI_STATE}"), error.code())),
        }
    }
    report
}

/// Back to what was saved, or to plain inheritance when what is there is the
/// owner-only DACL this module writes. `Ok(false)`: nothing to undo.
fn restore_one(path: &Path, saved: &Path, file: bool, sid: &Result<String, AclError>) -> Result<bool, AclError> {
    let read = |path: &Path| if file { win32::read_file_dacl(path) } else { win32::read_dacl(path) };
    let write = |path: &Path, sddl: &str| if file { win32::write_file_dacl(path, sddl) } else { win32::write_dacl(path, sddl) };
    if saved.exists() {
        let wanted = Descriptor { dacl: explicit_part(&parse_saved_descriptor(saved)?) };
        write(path, wanted.dacl())?;
        if !same_access(&Descriptor { dacl: explicit_part(&read(path)?) }, &wanted) {
            return Err(AclError::RestoreFailed);
        }
        let _ = fs::remove_file(saved);
        return Ok(true);
    }
    let current = read(path)?;
    let sid = sid.clone()?;
    if !(if file { file_is_private(&current, &sid) } else { is_owner_only(&current, &sid) }) {
        return Ok(false);
    }
    write(path, "D:")?;
    if read(path)?.protected() {
        return Err(AclError::RestoreFailed);
    }
    Ok(true)
}

/// The restore's counts, in the same shape as the workspaces'.
#[derive(Debug, Default)]
pub struct FilesRestore {
    pub restored: usize,
    pub untouched: usize,
    pub failures: Vec<(String, &'static str)>,
}

impl FilesRestore {
    pub fn to_json(&self) -> Value {
        json!({
            "restored": self.restored,
            "untouched": self.untouched,
            "failed": self.failures.len(),
            "failures": failure_list(&self.failures),
        })
    }
}

/// The owner's way back for the files and the tenant folders. The staging
/// directory stays owner-only: it holds nothing but temps in flight.
pub fn restore_all(user_data: &Path) -> FilesRestore {
    let sid = current_user_sid();
    let mut report = FilesRestore::default();
    let mut targets: Vec<(String, PathBuf, PathBuf, bool)> = profile_files(user_data)
        .into_iter()
        .map(|name| (name.clone(), user_data.join(&name), saved_path(user_data, "root", &name), true))
        .collect();
    for (tenant, path, _) in tenant_folders(user_data) {
        let old = path.parent().unwrap_or(&path).join(LEGACY_TENANT_UI_STATE);
        targets.push((format!("{WORKSPACE_STORE}/{tenant}/{LEGACY_TENANT_UI_STATE}"), old, saved_path(user_data, "tenant-files", &tenant), true));
        targets.push((format!("{WORKSPACE_STORE}/{tenant}/{TENANT_PRIVATE}"), path, saved_path(user_data, "tenants", &tenant), false));
    }
    for (label, path, saved, file) in targets {
        match exists(&path).and_then(|present| if present { restore_one(&path, &saved, file, &sid) } else { Ok(false) }) {
            Ok(true) => report.restored += 1,
            Ok(false) => report.untouched += 1,
            Err(error) => report.failures.push((label, error.code())),
        }
    }
    report
}

/// The dry run's lines for this half of the sweep, reading and writing nothing.
pub fn plan(user_data: &Path, sid: &str) -> Vec<(String, String)> {
    let mut lines = vec![(
        STAGING.to_owned(),
        if real_directory(&user_data.join(STAGING)) { "exists: judged with the declared directories" } else { "create owner-only" }.to_owned(),
    )];
    for name in profile_files(user_data) {
        let path = user_data.join(&name);
        let state = match win32::read_file_dacl(&path) {
            Ok(current) if file_is_private(&current, sid) => "private already".to_owned(),
            Ok(_) => "make owner-only".to_owned(),
            Err(_) if !path.exists() => "absent".to_owned(),
            Err(error) => format!("refused: {}", error.code()),
        };
        lines.push((name, state));
    }
    for (tenant, path, wanted) in tenant_folders(user_data) {
        let state = match (real_directory(&path), wanted) {
            (true, _) if win32::read_dacl(&path).is_ok_and(|current| is_owner_only(&current, sid)) => "private already",
            (true, _) => "make owner-only",
            (false, true) => "create owner-only",
            (false, false) => "left: no projects and no UI state here",
        };
        lines.push((format!("{WORKSPACE_STORE}/{tenant}/{TENANT_PRIVATE}"), state.to_owned()));
        let old = path.parent().unwrap_or(&path).join(LEGACY_TENANT_UI_STATE);
        if let Ok(current) = win32::read_file_dacl(&old) {
            let state = if file_is_private(&current, sid) { "private already, kept" } else { "make owner-only, keep" };
            lines.push((format!("{WORKSPACE_STORE}/{tenant}/{LEGACY_TENANT_UI_STATE}"), state.to_owned()));
        }
    }
    lines
}

#[cfg(test)]
mod tests;
