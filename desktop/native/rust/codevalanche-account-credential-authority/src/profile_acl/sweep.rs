//! The sweep the shell runs once per boot (`hardenProfileDirectories`), and
//! the owner's way back out of it (`restoreProfileDirectories`).
//!
//! The SID is read once per sweep, every "already private" answer comes from
//! an in-process read, and the workspace metadata gets what is left of
//! [`workspaces::SWEEP_BUDGET`]: a sweep with nothing to change starts no
//! process but the one `whoami`. `.tmp-private` is created before the
//! declared directories are judged, so the same pass proves it owner-only.

use super::{
    current_user_sid, declared_directories, harden_directory_as, profile_files, restore_directory, workspaces,
    AclError, Outcome,
};
use crate::Response;
use serde_json::json;
use std::path::Path;
use std::time::{Instant, SystemTime};

/// Every declared directory of this profile, in order, with what happened.
pub fn harden_profile_directories(user_data: &Path) -> Vec<(String, Result<Outcome, AclError>)> {
    let sid = current_user_sid();
    declared_directories(user_data)
        .into_iter()
        .map(|name| {
            let outcome = harden_directory_as(user_data, &name, &sid);
            (name, outcome)
        })
        .collect()
}

/// Undoes [`harden_profile_directories`] for every directory that has a saved
/// descriptor. Directories with nothing saved are reported, not failed.
pub fn restore_profile_directories(user_data: &Path) -> Vec<(String, Result<(), AclError>)> {
    declared_directories(user_data)
        .into_iter()
        .map(|name| {
            let outcome = restore_directory(user_data, &name);
            (name, outcome)
        })
        .collect()
}

/// `hardenProfileDirectories`.
///
/// The report is the answer, not the exit code: `allPrivate` is false when any
/// EXISTING declared directory or workspace metadata could not be proven
/// owner-only, or was deferred to the next boot, and the caller is the one
/// that decides what a false means for the boot it is in. A per-directory
/// `error` says which one and why; `workspaceMetadata` carries counts.
pub fn harden_response(user_data: &Path) -> Response {
    let started = Instant::now();
    let sid = current_user_sid();
    let mut all_private = true;
    let staging = sid.clone().and_then(|sid| profile_files::ensure_staging(user_data, &sid));
    let directories = declared_directories(user_data)
        .into_iter()
        .map(|name| match harden_directory_as(user_data, &name, &sid) {
            Ok(state) => json!({ "name": name, "outcome": state.code() }),
            Err(error) => {
                all_private = false;
                json!({ "name": name, "outcome": "failed", "error": error.code() })
            }
        })
        .collect::<Vec<_>>();
    let metadata = workspaces::harden_all(user_data, &sid, started + workspaces::SWEEP_BUDGET);
    all_private &= metadata.all_private();
    let files = profile_files::harden_all(user_data, &sid, staging, SystemTime::now());
    all_private &= files.all_private();
    Response::success(json!({
        "directories": directories,
        "workspaceMetadata": metadata.to_json(),
        "profileFiles": files.to_json(),
        "allPrivate": all_private,
        "elapsedMs": u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
    }))
}

/// `restoreProfileDirectories` — the owner's way back out of this change.
pub fn restore_response(user_data: &Path) -> Response {
    let mut all_restored = true;
    let directories = restore_profile_directories(user_data)
        .into_iter()
        .map(|(name, outcome)| match outcome {
            Ok(()) => json!({ "name": name, "outcome": "restored" }),
            Err(AclError::NotSaved) => json!({ "name": name, "outcome": "nothingSaved" }),
            Err(error) => {
                all_restored = false;
                json!({ "name": name, "outcome": "failed", "error": error.code() })
            }
        })
        .collect::<Vec<_>>();
    let metadata = workspaces::restore_all(user_data);
    all_restored &= metadata.failures.is_empty();
    let files = profile_files::restore_all(user_data);
    all_restored &= files.failures.is_empty();
    Response::success(json!({
        "directories": directories,
        "workspaceMetadata": metadata.to_json(),
        "profileFiles": files.to_json(),
        "allRestored": all_restored,
    }))
}
