//! Whether a folder is still the one the person confirmed. A path alone does
//! not say: another folder may stand there, put back from a backup.
use super::{capture_path_identity, file_identity::identities_equal, PathIdentity, ResetTarget};
use serde::Deserialize;
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

/// A folder of the plan the person was shown. The plan id leaves out those of
/// the next start: the app makes and removes some of them as it works.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShownFolder {
    pub path: PathBuf,
    pub fingerprint: String,
}

/// Whether something else has taken the place of a folder that was shown.
pub(super) fn replaced(targets: &[ResetTarget], shown: &[ShownFolder]) -> bool {
    shown.iter().any(|folder| {
        targets
            .iter()
            .any(|target| target.path == folder.path && target.fingerprint != folder.fingerprint)
    })
}

/// What the next start has to know of a folder. `None` for a file: the app
/// replaces its files with every save.
pub(super) fn of(target: &ResetTarget) -> io::Result<Option<PathIdentity>> {
    if target.kind != "directory" {
        return Ok(None);
    }
    capture_path_identity(&target.path)
        .map(Some)
        .map_err(io::Error::other)
}

/// Whether the folder at `path` may be deleted at the next start. One that the
/// reset already deleted (`made_again`) comes back as the app closes, and that
/// one is not older than the reset, whose record is `record`.
pub(super) fn may_go(
    path: &Path,
    confirmed: &PathIdentity,
    made_again: bool,
    record: &fs::Metadata,
) -> io::Result<bool> {
    let current = capture_path_identity(path).map_err(io::Error::other)?;
    if identities_equal(confirmed, &current) {
        return Ok(true);
    }
    let began = record
        .modified()?
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_millis();
    let born = current
        .birthtime_ms
        .parse::<u128>()
        .map_err(io::Error::other)?;
    // Windows gives a name that comes back within seconds its old birth time.
    Ok(made_again && (born >= began || current.birthtime_ms == confirmed.birthtime_ms))
}
