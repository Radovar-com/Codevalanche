use crate::{ProjectsError, ProjectsResult};
use codevalanche_contained_fs::{Access, ContainedFs, FsGrant, GrantMode};
use codevalanche_fs_atomic::{
    atomic::{AtomicPayload, AtomicWrite, AtomicWriteOptions},
    FsError, FsErrorCode, FsLimits,
};
use serde_json::Value;
use std::{
    fs as native,
    io::Write,
    path::{Component, Path, PathBuf},
};

/// Node's fs.stat identity vocabulary, obtained from the same native file
/// identity implementation used for Git race checks.
pub fn node_stat_stamp(file: &native::File) -> ProjectsResult<Value> {
    let (dev, ino, _, size, mtime, ctime, _) =
        crate::file_identity::file_signature_parts(file).ok_or_else(|| {
            ProjectsError::new(
                500,
                "file_identity_unavailable",
                records::STAT_ID_UNAVAILABLE,
            )
        })?;
    let millis = |n: i128| {
        let seconds = n.div_euclid(1_000_000_000);
        let nanos = n.rem_euclid(1_000_000_000);
        seconds as f64 * 1000.0 + nanos as f64 / 1_000_000.0
    };
    Ok(serde_json::json!([
        dev,
        ino,
        size,
        millis(mtime),
        millis(ctime)
    ]))
}

use codevalanche_platform::paths::is_link_or_reparse as is_reparse;

/// Check the component itself, including directory junctions. No result is
/// cached: a folder may be replaced even between two reads of one request.
pub fn component_is_redirect(path: &Path) -> std::io::Result<bool> {
    #[cfg(windows)]
    if let Some(attributes) = codevalanche_contained_fs::path_guard::drive_attributes(path) {
        return Ok(attributes & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT != 0);
    }
    native::symlink_metadata(path).map(|metadata| is_reparse(&metadata))
}

fn reparse_refusal() -> ProjectsError {
    ProjectsError::new(
        403,
        "path_reparse_point",
        records::REDIRECT_DENIED,
    )
}

#[cfg(windows)]
mod plain_windows;

pub fn verified_directory(path: &Path) -> bool {
    #[cfg(windows)]
    {
        plain_windows::plain_directory(path)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

fn verify_components(path: &Path) -> ProjectsResult<()> {
    #[cfg(windows)]
    if path.file_name().is_some() && path.parent().is_some_and(verified_directory) {
        return match component_is_redirect(path) {
            Ok(true) => Err(reparse_refusal()),
            Ok(false) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        };
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        if matches!(component, Component::CurDir) {
            continue;
        }
        current.push(component);
        // A Windows volume prefix (C: or \\?\C:) is not itself a directory
        // that can be lstat'ed; inspect it once the following root is present.
        if matches!(component, Component::Prefix(_)) {
            continue;
        }
        match component_is_redirect(&current) {
            Ok(true) => return Err(reparse_refusal()),
            Ok(_) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

pub fn assert_physical_directory(path: &Path) -> ProjectsResult<()> {
    if verified_directory(path) {
        return Ok(());
    }
    verify_components(path)?;
    if !native::metadata(path)?.is_dir() {
        return Err(ProjectsError::new(
            404,
            "workspace_root_missing",
            records::DIRECTORY_UNAVAILABLE,
        ));
    }
    Ok(())
}

/// The permissions of a file about to get a new name. Windows keeps none that matter here.
#[cfg(unix)]
pub fn permissions_for(root: &Path, path: &str, wanted: bool) -> ProjectsResult<Option<std::fs::Permissions>> {
    wanted.then(|| Ok(std::fs::metadata(checked_path(root, path, false)?)?.permissions())).transpose()
}
#[cfg(not(unix))]
pub fn permissions_for(_root: &Path, _path: &str, _wanted: bool) -> ProjectsResult<Option<std::fs::Permissions>> {
    Ok(None)
}
/// The new name is a new file; a script has to stay runnable.
pub fn keep_permissions(root: &Path, path: &str, permissions: Option<std::fs::Permissions>) -> ProjectsResult<()> {
    if let Some(permissions) = permissions {
        std::fs::set_permissions(checked_path(root, path, false)?, permissions)?;
    }
    Ok(())
}

/// Whether a path has a segment that names the folder above, also as Windows reads it: dots
/// and spaces at the end of a name are dropped there. Two dots inside a name are only a name,
/// as in `app/[...slug]/page.tsx`.
pub fn climbs(path: &str) -> bool {
    path.split(['/', '\\']).any(|s| s.len() > 1 && s.chars().all(|c| matches!(c, '.' | ' ')))
}

pub fn checked_path(root: &Path, relative: &str, for_write: bool) -> ProjectsResult<PathBuf> {
    assert_physical_directory(root)?;
    // This additional rule is the existing Projects path vocabulary.
    if relative.encode_utf16().count() > 240 || climbs(relative) {
        return Err(ProjectsError::new(
            400,
            "path_invalid",
            records::INVALID_WORKSPACE_PATH,
        ));
    }
    let mode = if for_write {
        GrantMode::ReadWrite
    } else {
        GrantMode::ReadOnly
    };
    let refused = |e: codevalanche_contained_fs::Refusal| {
        ProjectsError::new(400, "path_invalid", e.to_string())
    };
    // Speed audit item 8 (2026-11-08): `FsGrant::new` canonicalises the root
    // itself, so canonicalising it here first cost a second round trip to the
    // filesystem on every project path (26 per project on each unread scan).
    // The answers are unchanged: a root that cannot be canonicalised still
    // fails with its io error, and a relative root keeps the old order.
    let grant = if root.is_absolute() {
        FsGrant::new(root, mode).map_err(|e| match root.canonicalize() {
            Err(io) => ProjectsError::from(io),
            Ok(_) => refused(e),
        })?
    } else {
        FsGrant::new(root.canonicalize()?, mode).map_err(refused)?
    };
    let contained = ContainedFs::open(grant);
    contained
        .resolve(
            relative,
            if for_write {
                Access::Write
            } else {
                Access::Read
            },
        )
        .map_err(|e| ProjectsError::new(400, "path_invalid", e.to_string()))
}

pub fn read_json(path: &Path) -> ProjectsResult<Value> {
    Ok(serde_json::from_slice(&read_verified(path)?)?)
}

pub fn read_verified(path: &Path) -> ProjectsResult<Vec<u8>> {
    verify_components(path)?;
    Ok(native::read(path)?)
}

pub fn open_verified(path: &Path) -> ProjectsResult<native::File> {
    verify_components(path)?;
    Ok(native::File::open(path)?)
}

/// File identity and change time from the same physical handle. A missing
/// file is a source fact. A refusal or a filesystem without a stable file ID
/// cannot certify a cached projection.
pub fn verified_file_revision(path: &Path) -> ProjectsResult<Option<String>> {
    match open_verified(path) {
        Ok(file) => {
            let revision = crate::file_identity::file_signature_parts(&file)
                .filter(|(_, id, _, _, _, changed, _)| *id != 0 && *changed > 0 && file.metadata().is_ok_and(|m| m.is_file()))
                .ok_or_else(|| ProjectsError::new(503, "file_identity_unavailable", records::REVISION_ID_UNAVAILABLE))?;
            Ok(Some(format!("{revision:?}")))
        }
        Err(error) if error.status == 404 => Ok(None),
        Err(error) => Err(error),
    }
}

/// Whether this build may read a versioned document. A newer build that only adds to the format
/// moves `schemaVersion` up and records in `readableBy` the oldest version whose reader still
/// reads it, so a rollback keeps the person's data (as `codevalanche-store`'s `schema_compat`).
pub fn readable_schema(doc: &Value, version: u64) -> bool {
    match doc["schemaVersion"].as_u64() {
        Some(found) if found == version => true,
        Some(found) if found > version => doc["readableBy"].as_u64().is_some_and(|floor| floor <= version),
        _ => false,
    }
}

pub fn write_json(path: &Path, value: &Value) -> ProjectsResult<()> {
    let mut bytes = json_stringify(value, true).into_bytes();
    bytes.push(b'\n');
    write_atomic(path, &bytes)
}

#[path = "../../codevalanche-projects/src/fs.rs"]
mod records;
pub use records::json_stringify;

pub type ProjectFileContents<'a> = AtomicPayload<'a, ProjectsError>;

/// Stream private material after restricting the empty staging file on Unix.
pub fn private_stream<'a>(
    write: impl FnOnce(&mut dyn Write) -> ProjectsResult<()> + 'a,
) -> ProjectFileContents<'a> {
    AtomicPayload::Stream(Box::new(write))
}

pub use publish_project_record as write_atomic;

/// Set the project storage policy and hand off the bytes to the journal writer.
pub fn publish_project_record<'a>(
    path: &Path,
    contents: impl Into<ProjectFileContents<'a>>,
) -> ProjectsResult<()> {
    let contents = contents.into();
    let path = std::path::absolute(path)?;
    verify_components(&path)?;
    let anchor = path.ancestors().last().ok_or_else(|| {
        ProjectsError::new(400, "path_invalid", records::PARENT_REQUIRED)
    })?;
    let options = AtomicWriteOptions {
        create_parents: true,
        preserve_permissions: !matches!(contents, AtomicPayload::Stream(_)),
        ..AtomicWriteOptions::durable()
    };
    let limits = FsLimits {
        max_file_bytes: u64::MAX,
        ..FsLimits::DEFAULT
    };
    let mut writer = AtomicWrite::begin_under(anchor, &path, &options, &limits)
        .map_err(journal_error)?;
    if matches!(contents, AtomicPayload::Stream(_)) {
        writer.set_private_mode().map_err(journal_error)?;
    }
    writer.fill(
        contents,
        |error| ProjectsError::from(std::io::Error::other(error)),
        ProjectsError::from,
    )?;
    verify_components(&path)?;
    writer.commit_writable().map_err(journal_error)
}

fn journal_error(error: FsError) -> ProjectsError {
    let status = match error.code {
        FsErrorCode::NotFound => 404,
        FsErrorCode::PermissionDenied => 403,
        FsErrorCode::AlreadyExists => 409,
        FsErrorCode::UnexpectedLink => return reparse_refusal(),
        _ => 500,
    };
    ProjectsError::new(status, "io_error", error.to_string())
}

#[cfg(test)]
#[test]
fn p12_save_keeps_hidden_project_file() {
    use codevalanche_platform::core_os as platform;
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("date șantier.json");
    let file = platform::create_hidden(&path).unwrap();
    drop(file);
    write_atomic(&path, b"{}\n").unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"{}\n");
    assert_eq!(platform::hidden_attribute(&std::fs::metadata(&path).unwrap()), platform::WINDOWS.then_some(true));
}
