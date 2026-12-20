use codevalanche_host_api::HostRequest;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::File;
use std::path::{Path, PathBuf};

const MAX_PROTOCOL_BYTES: u64 = 4_096;
const MAX_CARRIED_FILES: usize = 128;
const MAX_PREFIX_CACHE_INDEX_BYTES: u64 = 64 * 1024;

#[derive(Debug)]
pub struct ValidatedBorrow {
    pub handles: Vec<File>,
    pub request: HostRequest,
    pub operation_id: String,
    pub offer_sha256: String,
    pub request_sha256: String,
    pub protocol_sha256: String,
    pub anchor_identity: String,
    pub resource: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CarriedFile {
    handle: String,
    identity: String,
    path: String,
    kind: CarriedFileKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum CarriedFileKind {
    Anchor,
    Protocol,
    Directory,
    CacheRoot,
    PendingSlot,
    IndexBefore,
    DeleteTarget,
    FinalSlot,
    IndexAfter,
    DurableReceipt,
    RequestLease,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum OfferMode {
    PreEffect,
    CommittedReplay,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Offer {
    resource: String,
    mode: OfferMode,
    operation_id: String,
    sender_pid: u32,
    sender_birth: String,
    receiver_pid: u32,
    receiver_birth: String,
    target_path: String,
    protocol_sha256: String,
    operation_sha256: String,
    files: Vec<CarriedFile>,
    operation: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProtocolDocument {
    schema: String,
    resource: String,
    target_path_sha256: String,
    anchor_identity_sha256: String,
}

pub fn validate_offer(value: Value) -> Result<ValidatedBorrow, String> {
    let offer_sha256 =
        codevalanche_sha256::sha256_hex(&serde_json::to_vec(&value).map_err(|_| "offer_invalid")?);
    let offer: Offer = serde_json::from_value(value).map_err(|_| "offer_invalid")?;
    validate_id(&offer.operation_id)?;
    validate_sha256(&offer.operation_sha256)?;
    validate_sha256(&offer.protocol_sha256)?;
    if offer.receiver_pid != std::process::id() || offer.receiver_birth != own_birth()? {
        return Err("receiver_identity_mismatch".into());
    }
    if offer.files.len() < 3 || offer.files.len() > MAX_CARRIED_FILES {
        return Err("carried_file_count_invalid".into());
    }
    let target = PathBuf::from(&offer.target_path);
    if !target.is_absolute() {
        return Err("target_path_invalid".into());
    }
    let anchor = &offer.files[0];
    let protocol = &offer.files[1];
    if anchor.kind != CarriedFileKind::Anchor || protocol.kind != CarriedFileKind::Protocol {
        return Err("carried_file_order_invalid".into());
    }
    let anchor_path = Path::new(&anchor.path);
    let protocol_path = Path::new(&protocol.path);
    let lock_path = anchor_path.parent().ok_or("anchor_parent_missing")?;
    if !anchor_path.is_absolute()
        || anchor_path.file_name().and_then(|value| value.to_str()) != Some("anchor")
        || protocol_path.parent() != Some(lock_path)
        || protocol_path.file_name().and_then(|value| value.to_str()) != Some("protocol.json")
        || lock_path.parent() != target.parent()
    {
        return Err("namespace_binding_mismatch".into());
    }
    let expected_lock_name = format!(
        "{}.lock",
        target
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or("target_name_invalid")?,
    );
    if lock_path.file_name().and_then(|value| value.to_str()) != Some(expected_lock_name.as_str()) {
        return Err("namespace_binding_mismatch".into());
    }
    let ancestors = lock_path.ancestors().collect::<Vec<_>>();
    if offer.files.len() < ancestors.len() + 2 {
        return Err("ancestor_chain_incomplete".into());
    }
    for (spec, expected) in offer.files[2..2 + ancestors.len()].iter().zip(&ancestors) {
        if spec.kind != CarriedFileKind::Directory || Path::new(&spec.path) != *expected {
            return Err("ancestor_chain_invalid".into());
        }
    }

    #[cfg(not(windows))]
    {
        let _ = offer;
        Err("borrow_unsupported".into())
    }
    #[cfg(windows)]
    {
        validate_offer_windows(offer, offer_sha256, &target)
    }
}

fn validate_id(value: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 160 || value.chars().any(char::is_control) {
        Err("operation_identity_invalid".into())
    } else {
        Ok(())
    }
}

fn validate_sha256(value: &str) -> Result<(), String> {
    if value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        Ok(())
    } else {
        Err("digest_invalid".into())
    }
}

#[cfg(windows)]
fn validate_offer_windows(
    offer: Offer,
    offer_sha256: String,
    target: &Path,
) -> Result<ValidatedBorrow, String> {
    use std::io::{Read, Seek, SeekFrom};

    let source = windows::Process::open(offer.sender_pid)?;
    if codevalanche_process_birth::birth_from_handle(source.0)? != offer.sender_birth {
        return Err("sender_identity_mismatch".into());
    }
    let mut handles = Vec::with_capacity(offer.files.len());
    for spec in &offer.files {
        let file = windows::duplicate(&source, &spec.handle)?;
        let directory = matches!(
            spec.kind,
            CarriedFileKind::Directory | CarriedFileKind::CacheRoot
        );
        if windows::identity(&file, directory)? != spec.identity {
            return Err("file_identity_mismatch".into());
        }
        if canonical_windows_path(&windows::final_path(&file)?)
            != canonical_windows_path(Path::new(&spec.path))
        {
            return Err("handle_path_mismatch".into());
        }
        handles.push(file);
    }

    let anchor_identity = offer.files[0].identity.clone();
    let protocol_file = handles.get_mut(1).ok_or("protocol_handle_missing")?;
    protocol_file
        .seek(SeekFrom::Start(0))
        .map_err(|_| "protocol_seek_failed")?;
    let mut protocol_bytes = Vec::new();
    protocol_file
        .take(MAX_PROTOCOL_BYTES + 1)
        .read_to_end(&mut protocol_bytes)
        .map_err(|_| "protocol_read_failed")?;
    if protocol_bytes.is_empty() || protocol_bytes.len() as u64 > MAX_PROTOCOL_BYTES {
        return Err("protocol_size_invalid".into());
    }
    if codevalanche_sha256::sha256_hex(&protocol_bytes) != offer.protocol_sha256 {
        return Err("protocol_digest_mismatch".into());
    }
    let marker: ProtocolDocument =
        serde_json::from_slice(&protocol_bytes).map_err(|_| "protocol_invalid")?;
    if marker.schema != "codevalanche.share-lease/v1"
        || marker.resource != offer.resource
        || marker.target_path_sha256
            != codevalanche_sha256::sha256_hex(target.to_string_lossy().as_bytes())
        || marker.anchor_identity_sha256
            != codevalanche_sha256::sha256_hex(anchor_identity.as_bytes())
    {
        return Err("protocol_binding_mismatch".into());
    }

    let request: HostRequest =
        serde_json::from_value(offer.operation).map_err(|_| "operation_invalid")?;
    let actual_request_sha256 = codevalanche_sha256::sha256_hex(
        &serde_json::to_vec(&request).map_err(|_| "operation_invalid")?,
    );
    if actual_request_sha256 != offer.operation_sha256 {
        return Err("operation_digest_mismatch".into());
    }
    match &request {
        HostRequest::FsWriteAtomic { path, .. }
            if offer.resource == "workspace-agent-tool-history"
                && offer.mode == OfferMode::PreEffect
                && path == target
                && offer.files.len()
                    == Path::new(&format!("{}.lock", target.to_string_lossy()))
                        .ancestors()
                        .count()
                        + 2 => {}
        HostRequest::FsLocalPrefixCacheCommit(cache)
            if offer.resource == "local-prefix-cache"
                && cache.operation_id == offer.operation_id
                && cache.cache_root == target =>
        {
            let common_count = Path::new(&format!("{}.lock", target.to_string_lossy()))
                .ancestors()
                .count()
                + 2;
            let lease = handles
                .get_mut(common_count)
                .ok_or("prefix_cache_request_lease_handle_missing")?;
            crate::local_prefix_cache_commit_win::validate_request_lease_handle(
                cache,
                lease,
                &offer.protocol_sha256,
                &marker.anchor_identity_sha256,
            )?;
            match offer.mode {
                OfferMode::PreEffect => {
                    validate_local_prefix_cache_handles(cache, &offer.files, &mut handles, target)?;
                }
                OfferMode::CommittedReplay => {
                    validate_local_prefix_cache_replay_handles(
                        cache,
                        &offer.files,
                        &mut handles,
                        target,
                    )?;
                }
            }
        }
        _ => return Err("borrow_scope_refused".into()),
    }
    Ok(ValidatedBorrow {
        handles,
        request,
        operation_id: offer.operation_id,
        offer_sha256,
        request_sha256: offer.operation_sha256,
        protocol_sha256: offer.protocol_sha256,
        anchor_identity,
        resource: offer.resource,
    })
}

#[cfg(windows)]
fn validate_local_prefix_cache_replay_handles(
    request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
    specs: &[CarriedFile],
    handles: &mut [File],
    target: &Path,
) -> Result<(), String> {
    let common = format!("{}.lock", target.to_string_lossy());
    let common_count = Path::new(&common).ancestors().count() + 2;
    let paths = crate::local_prefix_cache_commit_win::committed_replay_paths(request)
        .map_err(|error| error.to_owned())?;
    let replay_count = specs.len().saturating_sub(common_count);
    if !matches!(replay_count, 4 | 5) || handles.len() != specs.len() {
        return Err("prefix_cache_replay_handle_count_invalid".into());
    }
    let roles = [
        CarriedFileKind::RequestLease,
        CarriedFileKind::CacheRoot,
        CarriedFileKind::FinalSlot,
        CarriedFileKind::IndexAfter,
        CarriedFileKind::DurableReceipt,
    ];
    for ((spec, expected_path), expected_role) in specs[common_count..]
        .iter()
        .zip(paths[..replay_count].iter())
        .zip(roles[..replay_count].iter().copied())
    {
        if spec.kind != expected_role || Path::new(&spec.path) != expected_path {
            return Err("prefix_cache_replay_handle_binding_mismatch".into());
        }
    }
    crate::local_prefix_cache_commit_win::validate_committed_replay(
        request,
        &mut handles[common_count + 1..],
    )
}

#[cfg(windows)]
fn validate_local_prefix_cache_handles(
    request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
    specs: &[CarriedFile],
    handles: &mut [File],
    target: &Path,
) -> Result<(), String> {
    let expected = crate::local_prefix_cache_commit_win::validate_dormant_request(request)
        .map_err(|error| error.to_owned())?;
    let common = format!("{}.lock", target.to_string_lossy());
    let common_count = Path::new(&common).ancestors().count() + 2;
    if specs.len() != common_count + expected.len() {
        return Err("prefix_cache_handle_count_invalid".into());
    }
    let mut delete_index = 0_usize;
    for (offset, (spec, expected)) in specs[common_count..].iter().zip(expected).enumerate() {
        let kind_matches = matches!(
            (spec.kind, expected.role),
            (
                CarriedFileKind::RequestLease,
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::RequestLease
            ) | (
                CarriedFileKind::CacheRoot,
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::CacheRoot
            ) | (
                CarriedFileKind::PendingSlot,
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::PendingSlot
            ) | (
                CarriedFileKind::IndexBefore,
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::IndexBefore
            ) | (
                CarriedFileKind::DeleteTarget,
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::DeleteTarget
            )
        );
        if !kind_matches
            || Path::new(&spec.path) != expected.path
            || expected.directory != matches!(spec.kind, CarriedFileKind::CacheRoot)
            || expected.identity_sha256.as_deref().is_some_and(|digest| {
                codevalanche_sha256::sha256_hex(spec.identity.as_bytes()) != digest
            })
        {
            return Err("prefix_cache_handle_binding_mismatch".into());
        }
        let handle = handles
            .get_mut(common_count + offset)
            .ok_or("prefix_cache_handle_missing")?;
        if expected.role == crate::local_prefix_cache_commit_win::ExpectedHandleRole::RequestLease {
            continue;
        }
        if !expected.directory {
            let (expected_bytes, expected_sha256, read_cap) = match expected.role {
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::PendingSlot => {
                    (
                        Some(request.save_bytes),
                        request.save_sha256.as_str(),
                        request.save_bytes,
                    )
                }
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::IndexBefore => (
                    None,
                    request
                        .index_before_sha256
                        .as_deref()
                        .ok_or("prefix_cache_index_before_missing")?,
                    MAX_PREFIX_CACHE_INDEX_BYTES,
                ),
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::DeleteTarget => {
                    let delete = request
                        .delete_targets
                        .get(delete_index)
                        .ok_or("prefix_cache_delete_order_invalid")?;
                    delete_index += 1;
                    (Some(delete.size_bytes), delete.sha256.as_str(), delete.size_bytes)
                }
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::CacheRoot => {
                    return Err("prefix_cache_handle_kind_invalid".into())
                }
                crate::local_prefix_cache_commit_win::ExpectedHandleRole::RequestLease => {
                    return Err("prefix_cache_request_lease_order_invalid".into())
                }
            };
            if hash_bounded_handle(handle, expected_bytes, read_cap)? != expected_sha256 {
                return Err("prefix_cache_handle_content_mismatch".into());
            }
        }
    }
    require_absent(&target.join(&request.final_filename))?;
    require_absent(&target.join(&request.index_pending_filename))?;
    Ok(())
}

#[cfg(windows)]
fn hash_bounded_handle(
    file: &mut File,
    expected_bytes: Option<u64>,
    max_bytes: u64,
) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};

    let bytes = file
        .metadata()
        .map_err(|_| "prefix_cache_handle_metadata_failed")?
        .len();
    if bytes > max_bytes || expected_bytes.is_some_and(|expected| bytes != expected) {
        return Err("prefix_cache_handle_content_mismatch".into());
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "prefix_cache_handle_seek_failed")?;
    let mut hasher = codevalanche_sha256::Sha256::new();
    let mut remaining = bytes;
    let mut buffer = [0_u8; 64 * 1024];
    while remaining > 0 {
        let limit = usize::try_from(remaining.min(buffer.len() as u64)).unwrap();
        let read = file
            .read(&mut buffer[..limit])
            .map_err(|_| "prefix_cache_handle_read_failed")?;
        if read == 0 {
            return Err("prefix_cache_handle_content_mismatch".into());
        }
        hasher.update(&buffer[..read]);
        remaining -= read as u64;
    }
    Ok(codevalanche_sha256::to_hex(&hasher.finalize()))
}

#[cfg(windows)]
fn require_absent(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Ok(_) => Err("prefix_cache_target_not_absent".into()),
        Err(_) => Err("prefix_cache_target_state_unknown".into()),
    }
}

#[cfg(windows)]
fn canonical_windows_path(path: &Path) -> String {
    let mut value = path.to_string_lossy().replace('/', "\\");
    if let Some(rest) = value.strip_prefix(r"\\?\UNC\") {
        value = format!(r"\\{rest}");
    } else if let Some(rest) = value.strip_prefix(r"\\?\") {
        value = rest.to_owned();
    }
    while value.len() > 3 && value.ends_with('\\') {
        value.pop();
    }
    value.to_lowercase()
}

// The birth stamps an offer carries are written by the share-lease addon
// through this same function; the comparisons below are byte for byte.
#[cfg(windows)]
pub fn process_birth(pid: u32) -> Result<String, String> {
    let process = windows::Process::open(pid)?;
    codevalanche_process_birth::birth_from_handle(process.0)
}

#[cfg(not(windows))]
pub fn process_birth(_pid: u32) -> Result<String, String> {
    Err("borrow_unsupported".into())
}

#[cfg(windows)]
fn own_birth() -> Result<String, String> {
    codevalanche_process_birth::own_birth()
}

#[cfg(not(windows))]
fn own_birth() -> Result<String, String> {
    Err("borrow_unsupported".into())
}

#[cfg(all(test, windows))]
pub struct OfferFixture {
    pub offer: Value,
    _files: Vec<File>,
}

#[cfg(all(test, windows))]
pub fn offer_fixture(
    target: &Path,
    operation_id: &str,
    request: &HostRequest,
) -> Result<OfferFixture, String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};

    let lock_path = PathBuf::from(format!("{}.lock", target.to_string_lossy()));
    let anchor_path = lock_path.join("anchor");
    let protocol_path = lock_path.join("protocol.json");
    std::fs::create_dir(&lock_path).map_err(|error| error.to_string())?;
    codevalanche_fs_journal::atomic::write_scratch_file(&anchor_path, b"immutable-anchor\n").map_err(|error| error.to_string())?;
    let anchor = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .custom_flags(0x0020_0000)
        .open(&anchor_path)
        .map_err(|error| error.to_string())?;
    let anchor_identity = windows::identity(&anchor, false)?;
    let resource = match request {
        HostRequest::FsWriteAtomic { .. } => "workspace-agent-tool-history",
        HostRequest::FsLocalPrefixCacheCommit(_) => "local-prefix-cache",
        _ => return Err("borrow_scope_refused".into()),
    };
    let marker = serde_json::json!({
        "schema":"codevalanche.share-lease/v1",
        "resource":resource,
        "targetPathSha256":codevalanche_sha256::sha256_hex(target.to_string_lossy().as_bytes()),
        "anchorIdentitySha256":codevalanche_sha256::sha256_hex(anchor_identity.as_bytes()),
    });
    let protocol_bytes = serde_json::to_vec(&marker).map_err(|error| error.to_string())?;
    codevalanche_fs_journal::atomic::write_scratch_file(&protocol_path, &protocol_bytes).map_err(|error| error.to_string())?;
    let mut effective_request = request.clone();
    if let HostRequest::FsLocalPrefixCacheCommit(cache) = &mut effective_request {
        if cache.request_lease_id.len() != 36 {
            cache.request_lease_id = "11111111-1111-4111-8111-111111111111".into();
        }
        let requests = lock_path.join("requests");
        std::fs::create_dir(&requests).map_err(|error| error.to_string())?;
        let lease = serde_json::json!({
            "schema":"codevalanche.prefix-cache-request-lease/v1",
            "generation":"generation-test",
            "migrationReceiptSha256":"e".repeat(64),
            "operationId":cache.operation_id,
            "requestLeaseId":cache.request_lease_id,
            "cacheRootIdentitySha256":cache.cache_root_identity_sha256,
            "packageIdentitySha256":"f".repeat(64),
            "protocolSha256":codevalanche_sha256::sha256_hex(&protocol_bytes),
            "anchorIdentitySha256":codevalanche_sha256::sha256_hex(anchor_identity.as_bytes()),
        });
        let lease_bytes = serde_json::to_vec(&lease).map_err(|error| error.to_string())?;
        cache.request_lease_digest = codevalanche_sha256::sha256_hex(&lease_bytes);
        codevalanche_fs_journal::atomic::write_scratch_file(
            &requests.join(format!("{}.json", cache.request_lease_id)),
            &lease_bytes,
        )
        .map_err(|error| error.to_string())?;
    }
    let protocol = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x1)
        .custom_flags(0x0020_0000)
        .open(&protocol_path)
        .map_err(|error| error.to_string())?;

    let mut files = vec![anchor, protocol];
    let mut specs = vec![
        CarriedFile {
            handle: (files[0].as_raw_handle() as usize).to_string(),
            identity: anchor_identity,
            path: anchor_path.to_string_lossy().into_owned(),
            kind: CarriedFileKind::Anchor,
        },
        CarriedFile {
            handle: (files[1].as_raw_handle() as usize).to_string(),
            identity: windows::identity(&files[1], false)?,
            path: protocol_path.to_string_lossy().into_owned(),
            kind: CarriedFileKind::Protocol,
        },
    ];
    for directory in lock_path.ancestors() {
        let handle = std::fs::OpenOptions::new()
            .access_mode(0x80)
            .share_mode(0x1 | 0x2)
            .custom_flags(0x0200_0000 | 0x0020_0000)
            .open(directory)
            .map_err(|error| error.to_string())?;
        specs.push(CarriedFile {
            handle: (handle.as_raw_handle() as usize).to_string(),
            identity: windows::identity(&handle, true)?,
            path: directory.to_string_lossy().into_owned(),
            kind: CarriedFileKind::Directory,
        });
        files.push(handle);
    }
    if let HostRequest::FsLocalPrefixCacheCommit(cache) = &effective_request {
        let mut attach =
            |path: &Path, kind: CarriedFileKind, directory: bool| -> Result<(), String> {
                let handle = codevalanche_fs_journal::atomic::open_with_options(path, |options| {
                    options
                        .read(true)
                        .write(!directory && kind != CarriedFileKind::RequestLease)
                        .access_mode(if kind == CarriedFileKind::RequestLease {
                            0x8000_0000
                        } else if directory {
                            0x80
                        } else {
                            0x8000_0000 | 0x4000_0000 | 0x0001_0000
                        })
                        .share_mode(if kind == CarriedFileKind::RequestLease {
                            0x1
                        } else {
                            0x1 | 0x2
                        })
                        .custom_flags(if directory {
                            0x0200_0000 | 0x0020_0000
                        } else {
                            0x0020_0000
                        });
                })
                .map_err(|error| error.to_string())?;
                specs.push(CarriedFile {
                    handle: (handle.as_raw_handle() as usize).to_string(),
                    identity: windows::identity(&handle, directory)?,
                    path: path.to_string_lossy().into_owned(),
                    kind,
                });
                files.push(handle);
                Ok(())
            };
        attach(
            &crate::local_prefix_cache_commit_win::request_lease_path(cache)
                .map_err(|error| error.to_owned())?,
            CarriedFileKind::RequestLease,
            false,
        )?;
        attach(&cache.cache_root, CarriedFileKind::CacheRoot, true)?;
        attach(
            &cache.cache_root.join(&cache.pending_filename),
            CarriedFileKind::PendingSlot,
            false,
        )?;
        for delete in &cache.delete_targets {
            attach(
                &cache.cache_root.join(&delete.filename),
                CarriedFileKind::DeleteTarget,
                false,
            )?;
        }
        if cache.index_before_sha256.is_some() {
            attach(
                &cache.cache_root.join(&cache.index_filename),
                CarriedFileKind::IndexBefore,
                false,
            )?;
        }
    }
    let operation = serde_json::to_value(&effective_request).map_err(|error| error.to_string())?;
    let operation_bytes = serde_json::to_vec(&effective_request).map_err(|error| error.to_string())?;
    let offer = serde_json::to_value(Offer {
        resource: resource.to_owned(),
        mode: OfferMode::PreEffect,
        operation_id: operation_id.to_owned(),
        sender_pid: std::process::id(),
        sender_birth: own_birth()?,
        receiver_pid: std::process::id(),
        receiver_birth: own_birth()?,
        target_path: target.to_string_lossy().into_owned(),
        protocol_sha256: codevalanche_sha256::sha256_hex(&protocol_bytes),
        operation_sha256: codevalanche_sha256::sha256_hex(&operation_bytes),
        files: specs,
        operation,
    })
    .map_err(|error| error.to_string())?;
    Ok(OfferFixture {
        offer,
        _files: files,
    })
}

#[cfg(all(test, windows))]
pub fn directory_identity_sha256(path: &Path) -> Result<String, String> {
    use std::os::windows::fs::OpenOptionsExt;

    let handle = std::fs::OpenOptions::new()
        .access_mode(0x80)
        .share_mode(0x1 | 0x2)
        .custom_flags(0x0200_0000 | 0x0020_0000)
        .open(path)
        .map_err(|error| error.to_string())?;
    Ok(codevalanche_sha256::sha256_hex(
        windows::identity(&handle, true)?.as_bytes(),
    ))
}

#[cfg(all(test, windows))]
pub fn file_identity_sha256(path: &Path) -> Result<String, String> {
    use std::os::windows::fs::OpenOptionsExt;

    let handle = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x1 | 0x2)
        .custom_flags(0x0020_0000)
        .open(path)
        .map_err(|error| error.to_string())?;
    Ok(codevalanche_sha256::sha256_hex(
        windows::identity(&handle, false)?.as_bytes(),
    ))
}

#[cfg(windows)]
mod windows {
    use std::fs::File;
    use std::os::windows::io::{FromRawHandle, RawHandle};

    pub type Handle = *mut core::ffi::c_void;
    const DUPLICATE_SAME_ACCESS: u32 = 0x2;

    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct FileInformation {
        attributes: u32,
        created: FileTime,
        accessed: FileTime,
        written: FileTime,
        volume: u32,
        size_high: u32,
        size_low: u32,
        links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandle(handle: Handle, information: *mut FileInformation) -> i32;
        fn GetCurrentProcess() -> Handle;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
        fn CloseHandle(handle: Handle) -> i32;
        fn DuplicateHandle(
            source_process: Handle,
            source_handle: Handle,
            target_process: Handle,
            target_handle: *mut Handle,
            desired_access: u32,
            inherit: i32,
            options: u32,
        ) -> i32;
        fn GetFinalPathNameByHandleW(
            handle: Handle,
            path: *mut u16,
            capacity: u32,
            flags: u32,
        ) -> u32;
    }

    pub struct Process(pub Handle);

    impl Process {
        pub fn open(pid: u32) -> Result<Self, String> {
            let handle = unsafe { OpenProcess(0x40 | 0x1000, 0, pid) };
            if handle.is_null() {
                Err("process_open_failed".into())
            } else {
                Ok(Self(handle))
            }
        }
    }

    impl Drop for Process {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    pub fn duplicate(source: &Process, raw: &str) -> Result<File, String> {
        let raw = raw.parse::<usize>().map_err(|_| "handle_invalid")? as Handle;
        let mut duplicate = std::ptr::null_mut();
        if unsafe {
            DuplicateHandle(
                source.0,
                raw,
                GetCurrentProcess(),
                &mut duplicate,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        } == 0
        {
            return Err("handle_duplicate_failed".into());
        }
        Ok(unsafe { File::from_raw_handle(duplicate as RawHandle) })
    }

    pub fn identity(file: &File, directory: bool) -> Result<String, String> {
        use std::os::windows::io::AsRawHandle;
        let mut information = FileInformation::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as Handle, &mut information) }
            == 0
        {
            return Err("file_identity_unavailable".into());
        }
        if information.attributes & 0x400 != 0
            || (information.attributes & 0x10 != 0) != directory
            || (!directory && information.links != 1)
        {
            return Err("reparse_kind_or_hardlink_refused".into());
        }
        Ok(format!(
            "{:08x}:{:08x}{:08x}",
            information.volume, information.file_index_high, information.file_index_low
        ))
    }

    pub fn final_path(file: &File) -> Result<std::path::PathBuf, String> {
        use std::os::windows::ffi::OsStringExt;
        use std::os::windows::io::AsRawHandle;

        let mut buffer = vec![0_u16; 32_768];
        let length = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle() as Handle,
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                0,
            )
        };
        if length == 0 || length as usize >= buffer.len() {
            return Err("handle_path_unavailable".into());
        }
        buffer.truncate(length as usize);
        Ok(std::ffi::OsString::from_wide(&buffer).into())
    }
}

/// Conformance for the shared birth stamp, receiver side. The share-lease addon
/// writes `senderBirth`/`receiverBirth` with `codevalanche-process-birth`; this
/// host must read the same strings and keep its own refusals unchanged.
#[cfg(all(test, windows))]
mod birth_conformance_tests {
    use super::*;
    use std::os::windows::io::AsRawHandle;

    #[test]
    fn the_receiver_reads_the_shared_stamp_by_pid_and_needs_no_liveness() {
        let shared_own = codevalanche_process_birth::own_birth().unwrap();
        assert_eq!(process_birth(std::process::id()).unwrap(), shared_own);
        assert_eq!(own_birth().unwrap(), shared_own);
        let sort = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join("sort.exe");
        let mut child = std::process::Command::new(sort)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn a sender stand-in that waits on stdin");
        let shared =
            codevalanche_process_birth::birth_from_handle(child.as_raw_handle() as _).unwrap();
        assert_eq!(process_birth(child.id()).unwrap(), shared);
        drop(child.stdin.take());
        child.wait().expect("stand-in exits on EOF");
        // Unchanged receiver contract: identity, not liveness. The sender is
        // the side that refuses a dead peer (`process_not_live`).
        assert_eq!(process_birth(child.id()).unwrap(), shared);
        assert_eq!(process_birth(0).unwrap_err(), "process_open_failed");
    }

    #[test]
    fn an_offer_naming_another_birth_is_refused_with_the_unchanged_identity_error() {
        let root = std::env::temp_dir().join(format!(
            "codevalanche-birth-conformance-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("agent-tools.json");
        let request = HostRequest::FsWriteAtomic {
            path: target.clone(),
            content: "{}\n".into(),
            encoding: "utf8".into(),
            retain_staging: false,
        };
        let fixture = offer_fixture(&target, "birth-conformance", &request).unwrap();
        for (field, error) in [
            ("receiverBirth", "receiver_identity_mismatch"),
            ("senderBirth", "sender_identity_mismatch"),
        ] {
            let mut forged = fixture.offer.clone();
            let real: u64 = forged[field].as_str().unwrap().parse().unwrap();
            forged[field] = Value::String((real + 1).to_string());
            assert_eq!(validate_offer(forged).unwrap_err(), error, "{field}");
        }
        validate_offer(fixture.offer.clone()).expect("the unforged offer validates");
        drop(fixture);
        let _ = std::fs::remove_dir_all(&root);
    }
}
