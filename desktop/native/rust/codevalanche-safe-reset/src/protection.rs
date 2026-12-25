//! Durable, credential-free safety history for reset target planning.
use super::{
    is_reparse_or_symlink, normalize_comparable, validate_physical_root, RegisteredProject,
    ResetError, AT_NEXT_START, STATE_TARGETS,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::Path;

/// Credential-free safety history, outside every reset target. It stores only
/// app-owned target IDs; protected directory scopes are never forgotten.
/// The agents' journal reads it by the same name, to know what an older reset left.
pub const SAFE_RESET_PROTECTION_FILE: &str = codevalanche_agent_durable_writer::RESET_RECORD_FILE;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ResetProtection {
    pub(super) schema_version: u8,
    pub(super) protected_target_ids: BTreeSet<String>,
}
impl Default for ResetProtection {
    fn default() -> Self {
        Self {
            schema_version: 1,
            protected_target_ids: BTreeSet::new(),
        }
    }
}

pub(super) fn read_reset_protection(
    state_root: &Path,
) -> Result<Option<ResetProtection>, ResetError> {
    let path = state_root.join(SAFE_RESET_PROTECTION_FILE);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(value) => value,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(ResetError::new(
                "reset_protection_unreadable",
                "Cannot read protection metadata.",
            ))
        }
    };
    if !metadata.is_file() || is_reparse_or_symlink(&metadata) || metadata.len() > 1_048_576 {
        return Err(ResetError::new(
            "reset_protection_invalid",
            "Protection metadata must be a bounded regular file.",
        ));
    }
    let bytes = fs::read(&path).map_err(|_| {
        ResetError::new(
            "reset_protection_unreadable",
            "Cannot read protection metadata.",
        )
    })?;
    let record: ResetProtection = serde_json::from_slice(&bytes).map_err(|_| {
        ResetError::new(
            "reset_protection_invalid",
            "Protection metadata is malformed.",
        )
    })?;
    if record.schema_version != 1
        || record.protected_target_ids.iter().any(|id| {
            if let Some(name) = id.strip_prefix("state:") {
                return !STATE_TARGETS
                    .iter()
                    .chain(AT_NEXT_START)
                    .any(|(known, _)| *known == name);
            }
            if let Some(hash) = id.strip_prefix("registry:") {
                return hash.len() != 64
                    || !hash
                        .bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
            }
            id != "legacy:settings"
        })
    {
        return Err(ResetError::new(
            "reset_protection_invalid",
            "Protection metadata has an unsupported schema or target ID.",
        ));
    }
    Ok(Some(record))
}

/// What the app itself keeps beside the projects, none of it a project whose
/// registration went missing. `depth` is that of the folder holding the entry:
/// 0 is the store, 1 an account's part of it, where the projects lie. Every
/// other entry stays unexplained, and unexplained refuses the reset.
fn is_the_apps_own(path: &Path, metadata: &fs::Metadata, depth: usize) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if is_reparse_or_symlink(metadata) || depth > 1 {
        return false;
    }
    if metadata.is_file() {
        // An account's screen state before `.creator-private`, and the mark of
        // the account a part of the store belongs to.
        return name == "studio-ui-state.json" || name.starts_with("account-owner.");
    }
    match name {
        // An account's screen state, with its lock.
        ".creator-private" => holds_only_files(path, |_| true),
        // What moving a guest's projects to an account recorded.
        "profile-migrations" if depth == 0 => {
            holds_only_files(path, |name| name.ends_with(".json"))
        }
        _ => is_a_deleted_project(path, name),
    }
}

fn holds_only_files(folder: &Path, known: impl Fn(&str) -> bool) -> bool {
    fs::read_dir(folder).is_ok_and(|mut entries| {
        entries.all(|entry| {
            entry.is_ok_and(|entry| {
                entry.file_name().to_str().is_some_and(&known)
                    && fs::symlink_metadata(entry.path())
                        .is_ok_and(|kind| kind.is_file() && !is_reparse_or_symlink(&kind))
            })
        })
    })
}

/// A project kept in the app's data that the person deleted: its code stays
/// here, in the store, which no reset target reaches, under the marker the
/// deletion wrote once its app data was gone.
fn is_a_deleted_project(folder: &Path, id: &str) -> bool {
    let marker = folder.join("registry-removed.json");
    let read = fs::symlink_metadata(&marker)
        .is_ok_and(|kind| {
            kind.is_file() && !is_reparse_or_symlink(&kind) && kind.len() <= 1_048_576
        })
        .then(|| fs::read(&marker).ok())
        .flatten()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    read.is_some_and(|marker| marker["workspaceId"] == id && marker["appDataDeletedAt"].is_string())
        && fs::symlink_metadata(folder.join(".creator")).is_err()
}

pub(super) fn has_orphaned_registry(
    storage: &Path,
    known: &[RegisteredProject],
) -> Result<bool, ResetError> {
    fn walk(path: &Path, depth: usize, known: &[RegisteredProject]) -> Result<bool, ResetError> {
        if known.iter().any(|project| {
            normalize_comparable(path) == normalize_comparable(&project.registry_root)
        }) {
            return Ok(false);
        }
        let entries = fs::read_dir(path).map_err(|_| {
            ResetError::new(
                "reset_protection_history_unavailable",
                "Cannot classify registry history.",
            )
        })?;
        let mut any = false;
        for entry in entries {
            let entry = entry.map_err(|_| {
                ResetError::new(
                    "reset_protection_history_unavailable",
                    "Cannot classify registry history.",
                )
            })?;
            any = true;
            let metadata = fs::symlink_metadata(entry.path()).map_err(|_| {
                ResetError::new(
                    "reset_protection_history_unavailable",
                    "Cannot classify registry history.",
                )
            })?;
            if is_the_apps_own(&entry.path(), &metadata, depth) {
                continue;
            }
            if is_reparse_or_symlink(&metadata) || !metadata.is_dir() || depth >= 8 {
                return Ok(true);
            }
            if walk(&entry.path(), depth + 1, known)? {
                return Ok(true);
            }
        }
        // Fresh empty storage and its empty local namespace are unambiguous.
        Ok(!any
            && depth > 0
            && !(depth == 1 && path.file_name().is_some_and(|name| name == "local")))
    }
    walk(storage, 0, known)
}

pub(super) fn persist_reset_protection(
    state_root: &Path,
    next: &ResetProtection,
) -> Result<(), ResetError> {
    let state_root = validate_physical_root(state_root, "invalid_state_root")?;
    let existing = read_reset_protection(&state_root)?;
    let mut record = existing.unwrap_or_default();
    record
        .protected_target_ids
        .extend(next.protected_target_ids.iter().cloned());
    let bytes = serde_json::to_vec(&record).map_err(|_| {
        ResetError::new(
            "reset_protection_persist_failed",
            "Cannot encode protection metadata.",
        )
    })?;
    if bytes.len() > 1_048_576 {
        return Err(ResetError::new(
            "reset_protection_persist_failed",
            "Protection metadata exceeds its readable bound; reset deleted nothing.",
        ));
    }
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| {
            ResetError::new(
                "reset_protection_persist_failed",
                "Cannot create protection staging name.",
            )
        })?
        .as_nanos();
    let temporary = state_root.join(format!(
        ".safe-reset-protection-{}-{nonce}.tmp",
        std::process::id()
    ));
    let destination = state_root.join(SAFE_RESET_PROTECTION_FILE);
    let result = (|| {
        codevalanche_fs_atomic::atomic::create_new_file(&temporary, &bytes)?;
        // Ș1 (28 nov): the single write door's rename (written through on Windows).
        codevalanche_fs_atomic::atomic::replace_writable_from(&temporary, &destination)
            .map_err(io::Error::other)?;
        codevalanche_fs_atomic::atomic::open_existing_for_write(&destination)?.sync_all()?;
        #[cfg(unix)]
        fs::File::open(&state_root)?.sync_all()?;
        Ok::<(), io::Error>(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
        return Err(ResetError::new(
            "reset_protection_persist_failed",
            "Protection could not be persisted; reset deleted nothing.",
        ));
    }
    Ok(())
}
