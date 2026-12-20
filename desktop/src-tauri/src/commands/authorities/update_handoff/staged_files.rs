//! Reading the staged installer, its metadata and the rollback baseline without following links.

use super::*;

/// `VERSION_PATTERN`: no separators and no leading dot, so a version can never
/// escape the staging root through a path join.
pub(super) fn is_version(value: &str) -> bool {
    let bytes = value.as_bytes();
    !value.is_empty()
        && value.len() <= 64
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'_' | b'-'))
}

/// `FILE_PATTERN`, the same ASCII-only alphabet `update_receipts` accepts.
fn is_confined_file_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !value.is_empty()
        && value.len() <= 128
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(byte, b'.' | b' ' | b'_' | b'(' | b')' | b'+' | b'-')
        })
}

/// `is_canonical_installer_basename` in the satellite. Repeated here so the
/// shell refuses a name the satellite would refuse anyway — at the door, with
/// its own typed reason, rather than as an opaque `job_malformed` from a child.
fn is_canonical_installer_basename(value: &str) -> bool {
    if !is_confined_file_name(value) || !value.ends_with(".exe") {
        return false;
    }
    let stem = &value[..value.len() - 4];
    !stem.is_empty()
        && !stem.ends_with('.')
        && !stem.ends_with(' ')
        && value.trim_end_matches(['.', ' ']) == value
}

/// `/^[A-Za-z0-9+/]{86}==$/` — base64 SHA-512, electron-builder convention.
fn is_base64_sha512(value: &str) -> bool {
    value.len() == 88
        && value.ends_with("==")
        && value[..86]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'))
}

/// Lowercase only, the shape `hashIdentity` mints. An uppercase pin is
/// malformed rather than quietly case-folded.
pub(super) fn is_lowercase_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_https_artifact_url(value: &str) -> bool {
    if value.contains(['\r', '\n']) {
        return false;
    }
    url::Url::parse(value).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str().is_some_and(|host| !host.is_empty())
            && url.username().is_empty()
            && url.password().is_none()
    })
}

pub(super) fn text<'a>(record: &'a Map<String, Value>, key: &str) -> &'a str {
    record.get(key).and_then(Value::as_str).unwrap_or_default()
}

pub(super) fn staging_root(user_data_path: &Path) -> PathBuf {
    user_data_path.join(STAGING_DIR)
}

fn is_regular_file_without_reparse(metadata: &fs::Metadata) -> bool {
    if !metadata.file_type().is_file() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            == 0
    }
    #[cfg(unix)]
    {
        true
    }
    #[cfg(not(any(windows, unix)))]
    {
        true
    }
}

pub(super) fn is_regular_single_link(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !is_regular_file_without_reparse(&metadata) {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle as _;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };

        let Ok(file) = File::open(path) else {
            return false;
        };
        let mut information = std::mem::MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::zeroed();
        // SAFETY: `file` owns a live file handle for the duration of the call,
        // and `information` points at writable storage of the required type.
        let read = unsafe {
            GetFileInformationByHandle(
                file.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE,
                information.as_mut_ptr(),
            )
        };
        // SAFETY: a nonzero result initializes the entire output record;
        // short-circuit evaluation prevents reading it on failure.
        read != 0 && unsafe { information.assume_init() }.nNumberOfLinks == 1
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt as _;
        metadata.nlink() == 1
    }
    #[cfg(not(any(windows, unix)))]
    {
        true
    }
}

pub(super) fn is_directory_without_reparse(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.file_type().is_dir() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        metadata.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            == 0
    }
    #[cfg(not(windows))]
    {
        true
    }
}

fn directory_chain_without_reparse(root: &Path, target: &Path) -> bool {
    let Ok(relative) = target.strip_prefix(root) else {
        return false;
    };
    if !is_directory_without_reparse(root) {
        return false;
    }
    let mut current = root.to_path_buf();
    for component in relative.components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return false;
        }
        current.push(component);
        if !is_directory_without_reparse(&current) {
            return false;
        }
    }
    true
}

/// Confirms the artifact is a REGULAR FILE that canonicalizes back inside the
/// staging root, and returns its canonical path.
///
/// The final component is rejected as a link BEFORE canonicalization, and both
/// ends are canonicalized afterwards, so neither the file itself nor an
/// intermediate version-directory junction can redirect the handoff at
/// something outside the updater's own authority. This is the same discipline
/// `rollback_artifact_matches` applies to the rollback baseline, for the same
/// reason: a path is only evidence once it has been resolved.
fn confine_artifact(
    user_data_path: &Path,
    version: &str,
    file_name: &str,
) -> Result<PathBuf, &'static str> {
    let staging = staging_root(user_data_path);
    let version_dir = staging.join(version);
    let artifact = version_dir.join(file_name);
    if !directory_chain_without_reparse(&staging, &version_dir) {
        return Err(STAGED_INSTALLER_UNTRUSTED);
    }
    match fs::symlink_metadata(&artifact) {
        Ok(_) if is_regular_single_link(&artifact) => {}
        Ok(_) => return Err(STAGED_INSTALLER_UNTRUSTED),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(STAGED_INSTALLER_MISSING)
        }
        Err(_) => return Err(STAGED_INSTALLER_UNTRUSTED),
    }
    // `dunce`, not `std`, on BOTH sides. `fs::canonicalize` returns Windows'
    // verbatim `\\?\` form, and that path travels: it becomes the satellite's
    // `packagePath`, which the satellite hands to `ShellExecute` — an API that
    // does not accept verbatim paths. Canonicalising to the ordinary form keeps
    // the containment proof and keeps the path launchable.
    let canonical_staging =
        dunce::canonicalize(&staging).map_err(|_| STAGED_INSTALLER_UNTRUSTED)?;
    let canonical_artifact =
        dunce::canonicalize(&artifact).map_err(|_| STAGED_INSTALLER_UNTRUSTED)?;
    let relative = canonical_artifact
        .strip_prefix(&canonical_staging)
        .map_err(|_| STAGED_INSTALLER_UNTRUSTED)?;
    if relative.components().next().is_none()
        || relative
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return Err(STAGED_INSTALLER_UNTRUSTED);
    }
    Ok(canonical_artifact)
}

fn read_json_record(
    path: &Path,
    missing: &'static str,
    invalid: &'static str,
) -> Result<Map<String, Value>, &'static str> {
    match fs::symlink_metadata(path) {
        Ok(_) if is_regular_single_link(path) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Err(missing),
        _ => return Err(invalid),
    }
    let raw = match fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Err(missing),
        Err(_) => return Err(invalid),
    };
    serde_json::from_str::<Value>(&raw)
        .ok()
        .and_then(|value| value.as_object().cloned())
        .ok_or(invalid)
}

/// A positive byte count inside `Number.isSafeInteger`'s ceiling — the same
/// bound `validateCandidate` and the satellite's job contract both apply.
fn safe_size(record: &Map<String, Value>, key: &str) -> Option<u64> {
    record
        .get(key)
        .and_then(Value::as_u64)
        .filter(|size| *size > 0 && *size <= 9_007_199_254_740_991)
}

fn signer_pins(record: &Map<String, Value>) -> Result<Option<(String, String)>, &'static str> {
    let Some(pins) = record.get("signerPins") else {
        return Ok(None);
    };
    let pins = pins.as_object().ok_or(STAGED_METADATA_INVALID)?;
    let subject = text(pins, "subjectSha256");
    let thumbprint = text(pins, "thumbprintSha256");
    // BOTH or NEITHER, exactly as `validateStagedSignerIdentity` demands of the
    // same two pins. One pin alone is a half-check wearing the shape of a check.
    if !is_lowercase_sha256(subject) || !is_lowercase_sha256(thumbprint) {
        return Err(STAGED_METADATA_INVALID);
    }
    Ok(Some((subject.to_owned(), thumbprint.to_owned())))
}

fn publisher_allows_staging(staging: &Path) -> Result<(), &'static str> {
    // Unreadable markers and dangling links also refuse installation.
    match fs::symlink_metadata(staging.join(PUBLISHER_HALT_NAME)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        _ => Err(PUBLISHER_HALTED),
    }
}

pub(super) fn publisher_allows_installer(staged: &StagedInstaller) -> Result<(), &'static str> {
    let staging = staged
        .package_path
        .parent()
        .and_then(Path::parent)
        .ok_or(STAGED_INSTALLER_UNTRUSTED)?;
    publisher_allows_staging(staging)
}

/// Reads `<userData>/updates/<version>/download.json` and the artifact beside
/// it, refusing anything that is not exactly a ready, well-shaped record.
///
/// The version comes from the renderer (bounded by the adapter) and is checked
/// AGAIN here before any path is built from it. Every integrity field the
/// satellite's job needs must be present and in shape: a job assembled from a
/// record missing a digest would be a verification with a check quietly
/// dropped, which is worse than no verification.
pub fn resolve_staged_installer(
    user_data_path: &Path,
    version: &str,
) -> Result<StagedInstaller, &'static str> {
    if !is_version(version) {
        return Err(STAGED_METADATA_INVALID);
    }
    let staging = staging_root(user_data_path);
    publisher_allows_staging(&staging)?;
    let version_dir = staging.join(version);
    let metadata_path = version_dir.join(METADATA_NAME);
    if metadata_path.exists() && !directory_chain_without_reparse(&staging, &version_dir) {
        return Err(STAGED_INSTALLER_UNTRUSTED);
    }
    let record = read_json_record(
        &metadata_path,
        STAGED_METADATA_MISSING,
        STAGED_METADATA_INVALID,
    )?;
    let schema = text(&record, "schema");
    if (schema != METADATA_SCHEMA && schema != LEGACY_METADATA_SCHEMA)
        || text(&record, "version") != version
    {
        return Err(STAGED_METADATA_INVALID);
    }
    let phase = text(&record, "phase");
    let file_name = text(&record, "fileName").to_owned();
    let sha512 = text(&record, "sha512").to_owned();
    let artifact_url = text(&record, "artifactUrl").to_owned();
    if !is_canonical_installer_basename(&file_name)
        || !is_base64_sha512(&sha512)
        || !is_https_artifact_url(&artifact_url)
    {
        return Err(STAGED_METADATA_INVALID);
    }
    let size_bytes = safe_size(&record, "expectedTotalBytes").ok_or(STAGED_METADATA_INVALID)?;
    let signer_pins = signer_pins(&record)?;
    // Shape first, readiness second: a malformed record is malformed whatever
    // phase it claims, and reporting "not ready" for it would send a caller
    // back to wait for a download that can never produce a usable record.
    if phase != READY_PHASE {
        return Err(STAGED_NOT_READY);
    }
    let package_path = confine_artifact(user_data_path, version, &file_name)?;
    Ok(StagedInstaller {
        package_path,
        version: version.to_owned(),
        file_name,
        size_bytes,
        sha512,
        artifact_url,
        rollout_stage: match text(&record, "rolloutStage") {
            stage @ ("canary" | "staged" | "general") => stage.to_owned(),
            _ => "general".to_owned(),
        },
        signer_pins,
    })
}

/// Resolves the rollback baseline, and ONLY the exact one recorded.
///
/// `read_rollback_record` in `update_receipts` projects the four fields the
/// renderer reads and explicitly must never authorize a revert. This is the
/// authorization path: it binds the baseline's own file name, byte count and
/// digest, refuses any version other than the recorded `previousVersion`, and
/// requires the version's staged record to CORROBORATE the same artifact. Two
/// receipts that disagree about which bytes the previous version is means
/// neither is evidence, so neither is used.
pub fn resolve_rollback_installer(
    user_data_path: &Path,
    version: &str,
    current_version: &str,
) -> Result<StagedInstaller, &'static str> {
    if !is_version(version) || !is_version(current_version) {
        return Err(ROLLBACK_VERSION_MISMATCH);
    }
    let record = read_json_record(
        &staging_root(user_data_path).join(ROLLBACK_NAME),
        ROLLBACK_BASELINE_MISSING,
        ROLLBACK_BASELINE_INVALID,
    )?;
    if !update_receipts::is_accepted_rollback_schema(text(&record, "schema")) {
        return Err(ROLLBACK_BASELINE_INVALID);
    }
    let previous_version = text(&record, "previousVersion").to_owned();
    let to_version = text(&record, "toVersion").to_owned();
    let file_name = text(&record, "fileName").to_owned();
    let sha512 = text(&record, "sha512").to_owned();
    if !is_version(&previous_version)
        || !is_version(&to_version)
        || !is_canonical_installer_basename(&file_name)
        || !is_base64_sha512(&sha512)
    {
        return Err(ROLLBACK_BASELINE_INVALID);
    }
    let size_bytes = safe_size(&record, "sizeBytes").ok_or(ROLLBACK_BASELINE_INVALID)?;
    if previous_version != version || to_version != current_version {
        return Err(ROLLBACK_VERSION_MISMATCH);
    }
    // The staged record for that version is the second witness. It also carries
    // the artifact URL the manifest binding needs, which the baseline does not.
    let staged = resolve_staged_installer(user_data_path, &previous_version)
        .map_err(|_| ROLLBACK_BASELINE_UNBOUND)?;
    if staged.file_name != file_name || staged.sha512 != sha512 || staged.size_bytes != size_bytes {
        return Err(ROLLBACK_BASELINE_UNBOUND);
    }
    Ok(staged)
}
