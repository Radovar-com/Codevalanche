//! Persist the facts observed before a migration crosses its backup point.
//! The receipt carries provenance only. It does not authorize a database restore.

use std::{
    fs, io,
    path::{Path, PathBuf},
};

use codevalanche_fs_journal::{
    atomic::{replace_writable_file, AtomicWriteOptions},
    FsLimits,
};
use codevalanche_store::PreMigrationBackup;
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::install_rollback_recovery::{
    installer_alive, parse_journal, read_journal, recovery_mutex_name, same_release, Journal,
    JournalState, ASIDE_DIR, EXECUTOR_FILE, JOURNAL_FILE,
};

// The executable NSIS moves first and restores last. The rehearsal installer
// uses the same leaf name inside its own separate install directory.
const EXE_NAME: &str = "Codevalanche.exe";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Receipt<'a> {
    format: &'static str,
    attempt: &'a str,
    from_version: &'a str,
    to_version: &'a str,
    previous_exe_sha256: String,
    current_exe_sha256: String,
    database: &'a Path,
    copy: &'a str,
    copy_sha256: String,
    schema_version: u32,
    migration_point: u32,
}

struct Attempt {
    journal: Journal,
    journal_path: PathBuf,
    journal_text: String,
    current: PathBuf,
    previous: PathBuf,
}

fn matches_version(current: &str, target: &str) -> bool {
    // Accept the NSIS/Windows spellings of the same fourth component. A
    // version prefix (or only the first three components) is insufficient.
    same_release(current, target) && same_release(target, current)
}

fn plain_metadata(path: &Path) -> Option<fs::Metadata> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink() {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
    }
    Some(metadata)
}

fn plain_file(path: &Path) -> bool {
    plain_metadata(path).is_some_and(|metadata| metadata.is_file())
}

fn moved_canonical_exe(text: &str) -> bool {
    let mut body = text.lines().skip_while(|line| *line != "armed").skip(1);
    let mut moved = false;
    while let Some(line) = body.next() {
        match line {
            "committed" => return moved && body.all(str::is_empty),
            "armed" | "rolled-back" | "rb-incomplete" => return false,
            _ if line.starts_with("mutex=")
                || line.starts_with("from=")
                || line.starts_with("to=") =>
            {
                return false;
            }
            _ => moved |= line.strip_prefix("moved=") == Some(EXE_NAME),
        }
    }
    false
}

fn committed_attempt(executable: &Path, version: &str) -> Option<Attempt> {
    if !executable
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case(EXE_NAME)
        || !plain_file(executable)
    {
        return None;
    }
    let install = executable.parent()?;
    let aside = install.join(ASIDE_DIR);
    let previous = aside.join(EXE_NAME);
    let journal_path = install.join(JOURNAL_FILE);
    if !plain_metadata(&aside).is_some_and(|metadata| metadata.is_dir())
        || !plain_file(&previous)
        || !plain_file(&aside.join(EXECUTOR_FILE))
        || !plain_file(&journal_path)
    {
        return None;
    }
    let journal_text = read_journal(&journal_path)?;
    let journal = parse_journal(&journal_text);
    if journal.state != JournalState::Committed
        || journal.last != "committed"
        || !matches_version(version, &journal.to)
        || journal.from.is_empty()
        || matches_version(version, &journal.from)
        || recovery_mutex_name(&journal.mutex).is_none()
        || installer_alive(&journal.mutex)
        || !moved_canonical_exe(&journal_text)
    {
        return None;
    }
    Some(Attempt {
        journal,
        journal_path,
        journal_text,
        current: executable.to_owned(),
        previous,
    })
}

fn hash(path: &Path) -> io::Result<String> {
    let mut hasher = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hasher)?;
    Ok(format!("{:x}", hasher.finalize()))
}

fn receipt_path(copy: &Path) -> PathBuf {
    let mut path = copy.as_os_str().to_owned();
    path.push(".update-provenance.json");
    path.into()
}

fn persist(attempt: &Attempt, db_path: &Path, backup: &PreMigrationBackup) -> io::Result<()> {
    let database = db_path.canonicalize()?;
    let copy = backup.path.canonicalize()?;
    if database == copy || database.parent() != copy.parent() || !plain_file(&backup.path) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "copy is not a database sibling",
        ));
    }
    let receipt = Receipt {
        format: "codevalanche.update-migration-provenance@1",
        attempt: &attempt.journal.mutex,
        from_version: &attempt.journal.from,
        to_version: &attempt.journal.to,
        previous_exe_sha256: hash(&attempt.previous)?,
        current_exe_sha256: hash(&attempt.current)?,
        database: &database,
        copy: copy
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(io::ErrorKind::InvalidData)?,
        copy_sha256: hash(&copy)?,
        schema_version: backup.schema_version,
        migration_point: backup.point,
    };
    if installer_alive(&attempt.journal.mutex)
        || read_journal(&attempt.journal_path).as_deref() != Some(attempt.journal_text.as_str())
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "installer attempt changed",
        ));
    }
    let bytes = serde_json::to_vec(&receipt).map_err(io::Error::other)?;
    replace_writable_file(
        &receipt_path(&copy),
        &bytes,
        &AtomicWriteOptions::durable(),
        &FsLimits::DEFAULT,
    )
    .map_err(io::Error::other)
}

pub(crate) fn capture(db_path: &Path, backup: &PreMigrationBackup) {
    let Some(executable) = std::env::current_exe().ok() else {
        return;
    };
    let Some(resources) = crate::bootstrap::packaged_resources_dir() else {
        return;
    };
    let installed_resources = executable.parent().and_then(|dir| {
        crate::bootstrap::packaged_payload_root(dir)
            .canonicalize()
            .ok()
    });
    if installed_resources.is_none() || resources.canonicalize().ok() != installed_resources {
        return;
    }
    let Some((version, _)) = super::packaged_version_identity(Some(&resources)) else {
        return;
    };
    let Some(attempt) = committed_attempt(&executable, &version) else {
        return;
    };
    if let Err(error) = persist(&attempt, db_path, backup) {
        crate::logging::boot_event(
            "update.migration_provenance",
            "unwritten",
            Some(serde_json::json!({"kind": format!("{:?}", error.kind())})),
        );
    }
}

#[cfg(test)]
#[path = "update_migration_provenance_tests.rs"]
mod tests;
