//! The Codex release's operation lock and the authority's lease for it.
use super::*;

pub(super) struct OpenedHarnessManifestFile {
    pub(super) _file: fs::File,
    pub(super) bytes: Vec<u8>,
}

pub(super) const CLI_UPDATE_LEASE_SCHEMA: &str = "codevalanche.cli-update.lease@1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CliUpdateLeaseRecord {
    pub(super) schema: String,
    pub(super) cli_id: String,
    pub(super) lease_id: String,
    pub(super) created_at: String,
}

pub(super) struct CliOperationLock {
    pub(super) _file: fs::File,
    pub(super) _directories: Vec<fs::File>,
    #[cfg(not(windows))]
    pub(super) path: PathBuf,
}

impl Drop for CliOperationLock {
    fn drop(&mut self) {
        #[cfg(not(windows))]
        let _ = fs::remove_file(&self.path);
    }
}

pub(super) struct CliUpdateOperationGuard {
    pub(super) _lock: CliOperationLock,
    pub(super) _lease_file: OpenedHarnessManifestFile,
}

pub(super) fn acquire_cli_operation_lock(
    state_root: &Path,
    cli_id: &str,
) -> Result<CliOperationLock, String> {
    let invalid = || "cli_update_lease_invalid".to_string();
    if !cfg!(windows) {
        return Err("cli_update_unsupported_platform".to_string());
    }
    if !valid_state_root_path(&state_root.to_string_lossy()) || cli_id != "codex" {
        return Err(invalid());
    }
    let _state_root_handles = lock_manifest_parent_chain(state_root).map_err(|_| invalid())?;
    let harnesses = state_root.join("harnesses");
    ensure_plain_directory(&harnesses).map_err(|_| invalid())?;
    let lock_directory = harnesses.join("operation-locks");
    ensure_plain_directory(&lock_directory).map_err(|_| invalid())?;
    let directories = lock_manifest_parent_chain(&lock_directory).map_err(|_| invalid())?;
    let lock_path = lock_directory.join(format!("{cli_id}.lock"));
    let file = open_exclusive_cli_operation_lock(&lock_path)?;
    let metadata = file.metadata().map_err(|_| invalid())?;
    let identity = file_identity(&file).map_err(|_| invalid())?;
    if !metadata.is_file()
        || is_reparse_identity(identity)
        || identity.link_count != 1
        || identity.size != 0
    {
        return Err(invalid());
    }
    Ok(CliOperationLock {
        _file: file,
        _directories: directories,
        #[cfg(not(windows))]
        path: lock_path,
    })
}

#[cfg(windows)]
pub(super) fn open_exclusive_cli_operation_lock(path: &Path) -> Result<fs::File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| "cli_update_busy".to_string())
}

#[cfg(not(windows))]
pub(super) fn open_exclusive_cli_operation_lock(path: &Path) -> Result<fs::File, String> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "cli_update_busy".to_string())
}

pub(super) fn open_verified_cli_update_lease(
    state_root: &Path,
    cli_id: &str,
    expected_lease_id: &str,
) -> Result<OpenedHarnessManifestFile, String> {
    let invalid = || "cli_update_lease_invalid".to_string();
    if cli_id != "codex" || !is_cli_update_lease_id(expected_lease_id) {
        return Err(invalid());
    }
    let lease_directory = state_root.join("harnesses").join("update-leases");
    let _directories = lock_manifest_parent_chain(&lease_directory).map_err(|_| invalid())?;
    let path = lease_directory.join(format!("{cli_id}.json"));
    let opened = read_harness_manifest_file_once(&path, 4096).map_err(|_| invalid())?;
    let record: CliUpdateLeaseRecord =
        serde_json::from_slice(&opened.bytes).map_err(|_| invalid())?;
    if record.schema != CLI_UPDATE_LEASE_SCHEMA
        || record.cli_id != cli_id
        || record.lease_id != expected_lease_id
        || !is_rfc3339_utc_millis(&record.created_at)
    {
        return Err(invalid());
    }
    Ok(opened)
}

pub(super) fn acquire_cli_update_operation_guard(
    request: &UpdateRequest,
) -> Result<CliUpdateOperationGuard, String> {
    let invalid = || "cli_update_request_invalid".to_string();
    let state_root = Path::new(
        request
            .state_root
            .as_deref()
            .filter(|root| valid_state_root_path(root))
            .ok_or_else(invalid)?,
    );
    let lease_id = request.lease_id.as_deref().ok_or_else(invalid)?;
    let lock = acquire_cli_operation_lock(state_root, &request.cli_id)?;
    let lease_file = open_verified_cli_update_lease(state_root, &request.cli_id, lease_id)?;
    Ok(CliUpdateOperationGuard {
        _lock: lock,
        _lease_file: lease_file,
    })
}

pub(super) fn is_rfc3339_utc_millis(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 24
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[7] == b'-'
        && bytes[8..10].iter().all(u8::is_ascii_digit)
        && bytes[10] == b'T'
        && bytes[11..13].iter().all(u8::is_ascii_digit)
        && bytes[13] == b':'
        && bytes[14..16].iter().all(u8::is_ascii_digit)
        && bytes[16] == b':'
        && bytes[17..19].iter().all(u8::is_ascii_digit)
        && bytes[19] == b'.'
        && bytes[20..23].iter().all(u8::is_ascii_digit)
        && bytes[23] == b'Z'
}

pub(super) fn lock_manifest_parent_chain(parent: &Path) -> Result<Vec<fs::File>, String> {
    if !parent.is_absolute() || !has_only_normal_path_components(parent) {
        return Err("cli_update_pin_manifest_invalid".to_string());
    }
    let mut ancestors = parent.ancestors().collect::<Vec<_>>();
    ancestors.reverse();
    let mut handles = Vec::with_capacity(ancestors.len());
    for directory in ancestors {
        let before = fs::symlink_metadata(directory)
            .map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
        if !before.is_dir() || before.file_type().is_symlink() || metadata_is_reparse_point(&before)
        {
            return Err("cli_update_pin_manifest_invalid".to_string());
        }
        let handle = open_identity_lock(directory, true)
            .map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
        let identity =
            file_identity(&handle).map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
        let opened = handle
            .metadata()
            .map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
        if !opened.is_dir() || is_reparse_identity(identity) {
            return Err("cli_update_pin_manifest_invalid".to_string());
        }
        handles.push(handle);
    }
    Ok(handles)
}

pub(super) fn read_harness_manifest_file_once(
    path: &Path,
    max_bytes: usize,
) -> Result<OpenedHarnessManifestFile, String> {
    if !path.is_absolute() || !has_only_normal_path_components(path) {
        return Err("cli_update_pin_manifest_invalid".to_string());
    }
    let before =
        fs::symlink_metadata(path).map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
    if !before.is_file()
        || before.file_type().is_symlink()
        || metadata_is_reparse_point(&before)
        || before.len() > max_bytes as u64
    {
        return Err("cli_update_pin_manifest_invalid".to_string());
    }
    let mut file = open_identity_lock(path, false)
        .map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
    let before_identity =
        file_identity(&file).map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
    let opened_metadata = file
        .metadata()
        .map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
    if !opened_metadata.is_file()
        || is_reparse_identity(before_identity)
        || before_identity.link_count != 1
        || before_identity.size > max_bytes as u64
        || opened_metadata.len() != before_identity.size
    {
        return Err("cli_update_pin_manifest_invalid".to_string());
    }
    let mut bytes = Vec::with_capacity(before_identity.size as usize);
    (&mut file)
        .take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
    let after_identity =
        file_identity(&file).map_err(|_| "cli_update_pin_manifest_invalid".to_string())?;
    if bytes.len() > max_bytes
        || bytes.len() as u64 != before_identity.size
        || !before_identity.same_object(&after_identity, false)
    {
        return Err("cli_update_pin_manifest_invalid".to_string());
    }
    Ok(OpenedHarnessManifestFile { _file: file, bytes })
}

#[cfg(windows)]
pub(super) fn metadata_is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & 0x0000_0400 != 0
}

#[cfg(not(windows))]
pub(super) fn metadata_is_reparse_point(metadata: &fs::Metadata) -> bool {
    metadata.file_type().is_symlink()
}

pub(super) fn is_reparse_identity(identity: FileIdentity) -> bool {
    cfg!(windows) && identity.attributes & 0x0000_0400 != 0
}
