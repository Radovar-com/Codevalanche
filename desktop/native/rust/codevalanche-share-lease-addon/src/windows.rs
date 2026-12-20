use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::windows::{
    fs::OpenOptionsExt,
    io::{AsRawHandle, RawHandle},
};
use std::path::{Path, PathBuf};

use codevalanche_host_api::HostRequest;
// The offer's `senderBirth`/`receiverBirth` are compared byte for byte by the
// native host, which reads them through this same function.
use codevalanche_process_birth::{birth_from_handle, own_birth};
use serde::{Deserialize, Serialize};

type Handle = *mut core::ffi::c_void;

const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const DELETE_ACCESS: u32 = 0x0001_0000;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const FILE_SHARE_READ: u32 = 0x1;
const FILE_SHARE_WRITE: u32 = 0x2;
const MAX_PROTOCOL_BYTES: u64 = 4_096;
const MAX_OPERATION_BYTES: usize = 1024 * 1024;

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
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
    fn WaitForSingleObject(handle: Handle, milliseconds: u32) -> u32;
    fn FlushFileBuffers(handle: Handle) -> i32;
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CarriedFile {
    handle: String,
    identity: String,
    path: String,
    kind: CarriedFileKind,
}

#[derive(Debug, Clone, Copy, Serialize)]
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

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum OfferMode {
    PreEffect,
    CommittedReplay,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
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
    operation: serde_json::Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProtocolDocument {
    schema: String,
    resource: String,
    target_path_sha256: String,
    anchor_identity_sha256: String,
}

pub struct NativeShareLeaseGuard {
    files: Vec<File>,
    specs: Vec<CarriedFile>,
    target_path: String,
    resource: String,
    protocol_sha256: String,
    used: bool,
}

impl NativeShareLeaseGuard {
    pub fn acquire(anchor: &str, protocol: &str, target: &str) -> Result<Self, String> {
        let anchor = absolute(anchor, "absolute_anchor_required")?;
        let protocol = absolute(protocol, "absolute_protocol_required")?;
        let target = absolute(target, "absolute_target_required")?;
        let lock_path = anchor.parent().ok_or("anchor_parent_required")?;
        if protocol.parent() != Some(lock_path)
            || protocol.file_name().and_then(|v| v.to_str()) != Some("protocol.json")
        {
            return Err("protocol_binding_mismatch".into());
        }
        if anchor.file_name().and_then(|v| v.to_str()) != Some("anchor") {
            return Err("anchor_binding_mismatch".into());
        }
        let target_parent = target.parent().ok_or("target_parent_required")?;
        if lock_path.parent() != Some(target_parent) {
            return Err("target_parent_binding_mismatch".into());
        }
        let expected_lock_name = format!(
            "{}.lock",
            target
                .file_name()
                .and_then(|v| v.to_str())
                .ok_or("target_name_invalid")?
        );
        if lock_path.file_name().and_then(|v| v.to_str()) != Some(expected_lock_name.as_str()) {
            return Err("lock_namespace_mismatch".into());
        }

        let mut files = Vec::new();
        let mut specs = Vec::new();
        for directory in lock_path.ancestors() {
            let file = pin_directory(directory)?;
            specs.push(spec(&file, directory, CarriedFileKind::Directory)?);
            files.push(file);
        }

        let mut protocol_file = open_protocol(&protocol)?;
        let mut protocol_bytes = Vec::new();
        protocol_file
            .by_ref()
            .take(MAX_PROTOCOL_BYTES + 1)
            .read_to_end(&mut protocol_bytes)
            .map_err(|error| format!("protocol_read_failed:{error}"))?;
        if protocol_bytes.is_empty() || protocol_bytes.len() as u64 > MAX_PROTOCOL_BYTES {
            return Err("protocol_size_invalid".into());
        }
        let marker: ProtocolDocument =
            serde_json::from_slice(&protocol_bytes).map_err(|_| "protocol_invalid".to_owned())?;

        let anchor_file = open_anchor(&anchor)?;
        let anchor_identity = identity(&anchor_file, false)?;
        validate_protocol(&marker, &target, &anchor_identity)?;

        specs.insert(
            0,
            spec(&protocol_file, &protocol, CarriedFileKind::Protocol)?,
        );
        files.insert(0, protocol_file);
        specs.insert(0, spec(&anchor_file, &anchor, CarriedFileKind::Anchor)?);
        files.insert(0, anchor_file);

        Ok(Self {
            files,
            specs,
            target_path: target.to_string_lossy().into_owned(),
            resource: marker.resource,
            protocol_sha256: codevalanche_sha256::sha256_hex(&protocol_bytes),
            used: false,
        })
    }

    pub fn offer(
        &mut self,
        receiver_pid: u32,
        operation_id: String,
        operation: String,
    ) -> Result<String, String> {
        if self.used {
            return Err("guard_consumed".into());
        }
        self.used = true;
        if operation_id.is_empty()
            || operation_id.len() > 160
            || operation_id.chars().any(char::is_control)
            || operation.len() > MAX_OPERATION_BYTES
        {
            return Err("operation_identity_invalid".into());
        }
        let operation_value: serde_json::Value =
            serde_json::from_str(&operation).map_err(|_| "operation_invalid")?;
        let request: HostRequest =
            serde_json::from_value(operation_value).map_err(|_| "operation_invalid")?;
        let operation_value = serde_json::to_value(&request).map_err(|_| "operation_invalid")?;
        let operation_sha256 = codevalanche_sha256::sha256_hex(
            &serde_json::to_vec(&request).map_err(|_| "operation_invalid")?,
        );
        let mut mode = OfferMode::PreEffect;
        match &request {
            HostRequest::FsWriteAtomic { path, .. }
                if self.resource == "workspace-agent-tool-history"
                    && path == Path::new(&self.target_path) => {}
            HostRequest::FsLocalPrefixCacheCommit(cache)
                if self.resource == "local-prefix-cache"
                    && cache.resource == self.resource
                    && cache.operation_id == operation_id
                    && cache.cache_root == Path::new(&self.target_path) =>
            {
                let receipt = committed_receipt_path(cache, &operation_sha256)?;
                if receipt.is_some() || committed_shape_candidate(cache)? {
                    self.attach_local_prefix_cache_replay_handles(cache, receipt.as_deref())?;
                    mode = OfferMode::CommittedReplay;
                } else {
                    self.attach_local_prefix_cache_handles(cache)?;
                }
            }
            _ => return Err("guard_scope_refused".into()),
        }
        serde_json::to_string(&Offer {
            resource: self.resource.clone(),
            mode,
            operation_id,
            sender_pid: std::process::id(),
            sender_birth: own_birth()?,
            receiver_pid,
            receiver_birth: process_birth(receiver_pid)?,
            target_path: self.target_path.clone(),
            protocol_sha256: self.protocol_sha256.clone(),
            operation_sha256,
            files: self.specs.clone(),
            operation: operation_value,
        })
        .map_err(|error| format!("offer_serialize_failed:{error}"))
    }

    fn attach_local_prefix_cache_handles(
        &mut self,
        request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
    ) -> Result<(), String> {
        self.attach_request_lease(request)?;
        let root_handle = pin_directory(&request.cache_root)?;
        let root_identity = identity(&root_handle, true)?;
        if codevalanche_sha256::sha256_hex(root_identity.as_bytes())
            != request.cache_root_identity_sha256
        {
            return Err("cache_root_identity_mismatch".into());
        }
        self.specs.push(spec(
            &root_handle,
            &request.cache_root,
            CarriedFileKind::CacheRoot,
        )?);
        self.files.push(root_handle);

        let pending = request.cache_root.join(&request.pending_filename);
        let pending_handle = open_custodied_file(&pending)?;
        self.specs.push(spec(
            &pending_handle,
            &pending,
            CarriedFileKind::PendingSlot,
        )?);
        self.files.push(pending_handle);

        require_absent(&request.cache_root.join(&request.final_filename))?;
        require_absent(&request.cache_root.join(&request.index_pending_filename))?;
        for target in &request.delete_targets {
            let path = request.cache_root.join(&target.filename);
            let handle = open_custodied_file(&path)?;
            let file_identity = identity(&handle, false)?;
            if codevalanche_sha256::sha256_hex(file_identity.as_bytes()) != target.identity_sha256 {
                return Err("delete_target_identity_mismatch".into());
            }
            self.specs
                .push(spec(&handle, &path, CarriedFileKind::DeleteTarget)?);
            self.files.push(handle);
        }
        if request.index_before_sha256.is_some() {
            let index = request.cache_root.join(&request.index_filename);
            let index_handle = open_custodied_file(&index)?;
            self.specs
                .push(spec(&index_handle, &index, CarriedFileKind::IndexBefore)?);
            self.files.push(index_handle);
        }
        Ok(())
    }

    fn attach_local_prefix_cache_replay_handles(
        &mut self,
        request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
        receipt: Option<&Path>,
    ) -> Result<(), String> {
        self.attach_request_lease(request)?;
        let root_handle = pin_directory(&request.cache_root)?;
        let root_identity = identity(&root_handle, true)?;
        if codevalanche_sha256::sha256_hex(root_identity.as_bytes())
            != request.cache_root_identity_sha256
        {
            return Err("cache_root_identity_mismatch".into());
        }
        self.specs.push(spec(
            &root_handle,
            &request.cache_root,
            CarriedFileKind::CacheRoot,
        )?);
        self.files.push(root_handle);
        for (path, kind) in [
            (
                request.cache_root.join(&request.final_filename),
                CarriedFileKind::FinalSlot,
            ),
            (request.cache_root.join(&request.index_filename), CarriedFileKind::IndexAfter),
        ] {
            let handle = open_custodied_read(&path)?;
            self.specs.push(spec(&handle, &path, kind)?);
            self.files.push(handle);
        }
        if let Some(receipt) = receipt {
            let handle = open_custodied_read(receipt)?;
            self.specs.push(spec(
                &handle,
                receipt,
                CarriedFileKind::DurableReceipt,
            )?);
            self.files.push(handle);
        }
        Ok(())
    }

    fn attach_request_lease(
        &mut self,
        request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
    ) -> Result<(), String> {
        let lease = request_lease_path(request)?;
        let handle = open_request_lease(&lease)?;
        self.specs.push(spec(
            &handle,
            &lease,
            CarriedFileKind::RequestLease,
        )?);
        self.files.push(handle);
        Ok(())
    }
}

fn request_lease_path(
    request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
) -> Result<PathBuf, String> {
    let id = request.request_lease_id.as_bytes();
    if id.len() != 36
        || !id.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()
            }
        })
    {
        return Err("request_lease_id_invalid".into());
    }
    Ok(PathBuf::from(format!(
        "{}.lock",
        request.cache_root.to_string_lossy()
    ))
    .join("requests")
    .join(format!("{}.json", request.request_lease_id)))
}

fn committed_shape_candidate(
    request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
) -> Result<bool, String> {
    let regular = |path: &Path| -> Result<bool, String> {
        match std::fs::symlink_metadata(path) {
            Ok(metadata) => Ok(metadata.is_file() && !metadata.file_type().is_symlink()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(format!("committed_replay_state_unknown:{error}")),
        }
    };
    if regular(&request.cache_root.join(&request.pending_filename))?
        || !regular(&request.cache_root.join(&request.final_filename))?
        || !regular(&request.cache_root.join(&request.index_filename))?
        || regular(&request.cache_root.join(&request.index_pending_filename))?
    {
        return Ok(false);
    }
    for target in &request.delete_targets {
        if regular(&request.cache_root.join(&target.filename))? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn committed_receipt_path(
    request: &codevalanche_host_api::request::WireLocalPrefixCacheCommit,
    request_sha256: &str,
) -> Result<Option<PathBuf>, String> {
    let namespace = request
        .cache_namespace_sha256
        .get(..16)
        .ok_or("cache_namespace_invalid")?;
    let parent = request.cache_root.parent().ok_or("cache_root_parent_missing")?;
    let transaction = codevalanche_sha256::sha256_hex(
        format!(
            "{}\0{}\0{request_sha256}",
            request.resource, request.operation_id
        )
        .as_bytes(),
    );
    let path = parent
        .join(format!(".codevalanche-prefix-cache-journal.{namespace}"))
        .join(format!("{transaction}.receipt.json"));
    match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => Ok(Some(path)),
        Ok(_) => Err("durable_receipt_kind_invalid".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("durable_receipt_state_unknown:{error}")),
    }
}

fn validate_protocol(
    marker: &ProtocolDocument,
    target: &Path,
    anchor_identity: &str,
) -> Result<(), String> {
    if marker.schema != "codevalanche.share-lease/v1"
        || !matches!(
            marker.resource.as_str(),
            "workspace-agent-tool-history" | "local-prefix-cache"
        )
        || marker.target_path_sha256
            != codevalanche_sha256::sha256_hex(target.to_string_lossy().as_bytes())
        || marker.anchor_identity_sha256
            != codevalanche_sha256::sha256_hex(anchor_identity.as_bytes())
    {
        return Err("protocol_binding_mismatch".into());
    }
    Ok(())
}

fn absolute(value: &str, error: &'static str) -> Result<PathBuf, String> {
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        return Err(error.into());
    }
    Ok(path)
}

fn open_anchor(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .read(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("anchor_open_failed:{error}"))
}

fn open_protocol(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("protocol_open_failed:{error}"))
}

fn open_custodied_file(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE_ACCESS)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("custodied_file_open_failed:{error}"))
}

fn open_custodied_read(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .access_mode(GENERIC_READ)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("custodied_read_open_failed:{error}"))
}

fn open_request_lease(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .access_mode(GENERIC_READ)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("request_lease_open_failed:{error}"))
}

fn require_absent(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Ok(_) => Err("prefix_cache_target_not_absent".into()),
        Err(_) => Err("prefix_cache_target_state_unknown".into()),
    }
}

fn pin_directory(path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|error| format!("ancestor_open_failed:{error}"))
}

fn spec(file: &File, path: &Path, kind: CarriedFileKind) -> Result<CarriedFile, String> {
    Ok(CarriedFile {
        handle: (file.as_raw_handle() as usize).to_string(),
        identity: identity(
            file,
            matches!(
                kind,
                CarriedFileKind::Directory | CarriedFileKind::CacheRoot
            ),
        )?,
        path: path.to_string_lossy().into_owned(),
        kind,
    })
}

fn identity(file: &File, directory: bool) -> Result<String, String> {
    let mut information = FileInformation::default();
    if unsafe {
        GetFileInformationByHandle(
            file.as_raw_handle() as RawHandle as Handle,
            &mut information,
        )
    } == 0
    {
        return Err("file_identity_unavailable".into());
    }
    if information.attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (information.attributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
        || (!directory && information.links != 1)
    {
        return Err("reparse_kind_or_hardlink_refused".into());
    }
    Ok(format!(
        "{:08x}:{:08x}{:08x}",
        information.volume, information.file_index_high, information.file_index_low
    ))
}

struct Process(Handle);

impl Drop for Process {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn process(pid: u32) -> Result<Process, String> {
    let handle = unsafe { OpenProcess(0x0010_0000 | 0x40 | 0x1000, 0, pid) };
    if handle.is_null() {
        Err("process_open_failed".into())
    } else {
        Ok(Process(handle))
    }
}

pub fn process_birth(pid: u32) -> Result<String, String> {
    let process = process(pid)?;
    if unsafe { WaitForSingleObject(process.0, 0) } != 0x0000_0102 {
        return Err("process_not_live".into());
    }
    birth_from_handle(process.0)
}

pub fn sync_existing_directory(path: &str, expected_identity_sha256: &str) -> Result<(), String> {
    let path = absolute(path, "absolute_directory_required")?;
    if expected_identity_sha256.len() != 64
        || !expected_identity_sha256
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err("directory_identity_digest_invalid".into());
    }
    let directory = OpenOptions::new()
        .access_mode(GENERIC_READ | GENERIC_WRITE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&path)
        .map_err(|error| format!("directory_sync_open_failed:{error}"))?;
    let observed = codevalanche_sha256::sha256_hex(identity(&directory, true)?.as_bytes());
    if observed != expected_identity_sha256 {
        return Err("directory_identity_changed".into());
    }
    if unsafe { FlushFileBuffers(directory.as_raw_handle() as RawHandle as Handle) } == 0 {
        return Err(format!(
            "directory_sync_failed:{}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "codevalanche-share-lease-addon-{name}-{}",
                std::process::id(),
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn current_process_birth_is_stable() {
        assert_eq!(
            process_birth(std::process::id()).unwrap(),
            own_birth().unwrap()
        );
    }

    /// Conformance for the shared birth stamp, sender side: a live receiver's
    /// stamp read by pid equals the stamp the native host computes from a handle
    /// to the same process. The liveness rule and the refusals stay this caller's own.
    #[test]
    fn receiver_birth_by_pid_is_the_shared_stamp_and_liveness_is_still_required() {
        use std::os::windows::io::AsRawHandle;
        let sort = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join("sort.exe");
        let mut child = std::process::Command::new(sort)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn a receiver that waits on stdin");
        let shared = birth_from_handle(child.as_raw_handle() as Handle).unwrap();
        assert_eq!(process_birth(child.id()).unwrap(), shared);
        drop(child.stdin.take());
        child.wait().expect("receiver exits on EOF");
        // The pid cannot be reused while `child` holds its handle.
        assert_eq!(process_birth(child.id()).unwrap_err(), "process_not_live");
        assert_eq!(process_birth(0).unwrap_err(), "process_open_failed");
    }

    #[test]
    fn relative_paths_are_refused_before_filesystem_access() {
        let error = match NativeShareLeaseGuard::acquire("anchor", "protocol.json", "target") {
            Ok(_) => panic!("relative paths must refuse"),
            Err(error) => error,
        };
        assert_eq!(error, "absolute_anchor_required",);
    }

    #[test]
    fn existing_marker_anchor_and_ancestors_are_pinned_into_one_offer() {
        let scratch = Scratch::new("offer");
        let target = scratch.0.join("agent-tools.json");
        let lock_path = scratch.0.join("agent-tools.json.lock");
        let anchor = lock_path.join("anchor");
        let protocol = lock_path.join("protocol.json");
        std::fs::create_dir(&lock_path).unwrap();
        std::fs::write(&anchor, b"immutable-anchor\n").unwrap();
        let anchor_file = open_anchor(&anchor).unwrap();
        let anchor_identity = identity(&anchor_file, false).unwrap();
        drop(anchor_file);
        let marker = serde_json::json!({
            "schema":"codevalanche.share-lease/v1",
            "resource":"workspace-agent-tool-history",
            "targetPathSha256":codevalanche_sha256::sha256_hex(target.to_string_lossy().as_bytes()),
            "anchorIdentitySha256":codevalanche_sha256::sha256_hex(anchor_identity.as_bytes()),
        });
        let protocol_bytes = serde_json::to_vec(&marker).unwrap();
        std::fs::write(&protocol, &protocol_bytes).unwrap();

        let mut guard = NativeShareLeaseGuard::acquire(
            &anchor.to_string_lossy(),
            &protocol.to_string_lossy(),
            &target.to_string_lossy(),
        )
        .unwrap();
        assert!(
            std::fs::rename(&lock_path, scratch.0.join("moved.lock")).is_err(),
            "pinned namespace remained renameable",
        );
        let operation = serde_json::json!({
            "type":"fsWriteAtomic",
            "path":target.to_string_lossy(),
            "content":"{}",
            "encoding":"utf8",
        })
        .to_string();
        let offer: serde_json::Value = serde_json::from_str(
            &guard
                .offer(
                    std::process::id(),
                    "workspace-agent-tool-history:operation-1".into(),
                    operation,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(offer["targetPath"], target.to_string_lossy().as_ref());
        assert_eq!(offer["resource"], "workspace-agent-tool-history");
        // The two wire fields the native host recomputes, from the shared stamp.
        let shared_birth = codevalanche_process_birth::own_birth().unwrap();
        assert_eq!(offer["senderBirth"], shared_birth.as_str());
        assert_eq!(offer["receiverBirth"], shared_birth.as_str());
        assert_eq!(offer["files"][0]["kind"], "anchor");
        assert_eq!(offer["files"][1]["kind"], "protocol");
        assert!(offer["files"].as_array().unwrap().len() >= 4);
        let parsed_request: HostRequest =
            serde_json::from_value(offer["operation"].clone()).unwrap();
        assert_eq!(
            offer["operationSha256"],
            codevalanche_sha256::sha256_hex(&serde_json::to_vec(&parsed_request).unwrap()),
        );
        assert_eq!(
            guard
                .offer(
                    std::process::id(),
                    "workspace-agent-tool-history:operation-1".into(),
                    "{}".into(),
                )
                .unwrap_err(),
            "guard_consumed",
        );
        drop(guard);
        std::fs::rename(&lock_path, scratch.0.join("moved.lock"))
            .expect("dropping the guard releases custody");
    }

    #[test]
    fn local_prefix_cache_offer_carries_the_closed_handle_set_without_effects() {
        let scratch = Scratch::new("prefix-cache-offer");
        let cache_root = scratch.0.join("cache");
        std::fs::create_dir(&cache_root).unwrap();
        let lock_path = scratch.0.join("cache.lock");
        let anchor = lock_path.join("anchor");
        let protocol = lock_path.join("protocol.json");
        std::fs::create_dir(&lock_path).unwrap();
        std::fs::write(&anchor, b"immutable-anchor\n").unwrap();
        let anchor_file = open_anchor(&anchor).unwrap();
        let anchor_identity = identity(&anchor_file, false).unwrap();
        drop(anchor_file);
        let marker = serde_json::json!({
            "schema":"codevalanche.share-lease/v1",
            "resource":"local-prefix-cache",
            "targetPathSha256":codevalanche_sha256::sha256_hex(cache_root.to_string_lossy().as_bytes()),
            "anchorIdentitySha256":codevalanche_sha256::sha256_hex(anchor_identity.as_bytes()),
        });
        let protocol_bytes = serde_json::to_vec(&marker).unwrap();
        std::fs::write(&protocol, &protocol_bytes).unwrap();

        let affinity = "a".repeat(64);
        let publication = "b".repeat(32);
        let pending_filename = format!("{affinity}.{publication}.pending");
        let final_filename = format!("{affinity}.{publication}.slot");
        let pending = cache_root.join(&pending_filename);
        let save = b"vendor-prefix";
        std::fs::write(&pending, save).unwrap();
        let delete_filename = format!("{}.{}.slot", "9".repeat(64), "8".repeat(32));
        let delete_path = cache_root.join(&delete_filename);
        let delete_bytes = b"old-prefix";
        std::fs::write(&delete_path, delete_bytes).unwrap();
        let delete_handle = open_custodied_file(&delete_path).unwrap();
        let delete_identity_sha256 = codevalanche_sha256::sha256_hex(
            identity(&delete_handle, false).unwrap().as_bytes(),
        );
        drop(delete_handle);
        let index_before = b"old-index";
        std::fs::write(cache_root.join("index.json"), index_before).unwrap();
        let namespace = "c".repeat(64);
        let save_sha256 = codevalanche_sha256::sha256_hex(save);
        let index = serde_json::to_vec(&serde_json::json!({
            "format":"codevalanche.prompt_cache_index.v1",
            "namespace":namespace,
            "entries":[{
                "affinity":affinity,
                "filename":final_filename,
                "sizeBytes":save.len(),
                "sha256":save_sha256,
                "lastUsedMs":1,
            }],
        }))
        .unwrap();
        let root_handle = pin_directory(&cache_root).unwrap();
        let root_identity_sha256 =
            codevalanche_sha256::sha256_hex(identity(&root_handle, true).unwrap().as_bytes());
        drop(root_handle);
        let request_lease_id = "11111111-1111-4111-8111-111111111111";
        let lease = serde_json::json!({
            "schema":"codevalanche.prefix-cache-request-lease/v1",
            "generation":"generation-test",
            "migrationReceiptSha256":"e".repeat(64),
            "operationId":"cache-operation-1",
            "requestLeaseId":request_lease_id,
            "cacheRootIdentitySha256":root_identity_sha256,
            "packageIdentitySha256":"f".repeat(64),
            "protocolSha256":codevalanche_sha256::sha256_hex(&protocol_bytes),
            "anchorIdentitySha256":codevalanche_sha256::sha256_hex(anchor_identity.as_bytes()),
        });
        let lease_bytes = serde_json::to_vec(&lease).unwrap();
        let requests = lock_path.join("requests");
        std::fs::create_dir(&requests).unwrap();
        std::fs::write(requests.join(format!("{request_lease_id}.json")), &lease_bytes).unwrap();
        let operation = serde_json::json!({
            "type":"fsLocalPrefixCacheCommit",
            "resource":"local-prefix-cache",
            "operationId":"cache-operation-1",
            "requestLeaseId":request_lease_id,
            "requestLeaseDigest":codevalanche_sha256::sha256_hex(&lease_bytes),
            "cacheRoot":cache_root,
            "cacheRootIdentitySha256":root_identity_sha256,
            "cacheNamespaceSha256":namespace,
            "slotId":0,
            "affinitySha256":affinity,
            "slotIdentityBeforeSha256":delete_identity_sha256,
            "pendingFilename":pending_filename,
            "finalFilename":final_filename,
            "publicationId":publication,
            "saveBytes":save.len(),
            "saveSha256":save_sha256,
            "indexFilename":"index.json",
            "indexPendingFilename":"index.pending",
            "indexBeforeSha256":codevalanche_sha256::sha256_hex(index_before),
            "indexAfterSha256":codevalanche_sha256::sha256_hex(&index),
            "indexDocumentBase64":"e30=",
            "entryCountAfter":1,
            "totalBytesAfter":save.len(),
            "deleteTargets":[{
                "filename":delete_filename,
                "identitySha256":delete_identity_sha256,
                "sizeBytes":delete_bytes.len(),
                "sha256":codevalanche_sha256::sha256_hex(delete_bytes),
            }],
            "maxEntries":8,
            "fileUpperBoundBytes":1024,
            "totalUpperBoundBytes":2048,
        })
        .to_string();
        let mut guard = NativeShareLeaseGuard::acquire(
            &anchor.to_string_lossy(),
            &protocol.to_string_lossy(),
            &cache_root.to_string_lossy(),
        )
        .unwrap();
        let offer: serde_json::Value = serde_json::from_str(
            &guard
                .offer(std::process::id(), "cache-operation-1".into(), operation)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(offer["resource"], "local-prefix-cache");
        let roles = offer["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| file["kind"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert!(roles.ends_with(&[
            "cacheRoot",
            "pendingSlot",
            "deleteTarget",
            "indexBefore",
        ]));
        assert!(std::fs::rename(&pending, cache_root.join("moved.pending")).is_err());
        assert!(!cache_root.join(&final_filename).exists());
        assert_eq!(std::fs::read(cache_root.join("index.json")).unwrap(), index_before);
        assert_eq!(std::fs::read(&delete_path).unwrap(), delete_bytes);
        drop(guard);
        std::fs::rename(&pending, cache_root.join("moved.pending"))
            .expect("dropping the sender guard releases pending custody");
    }

    #[test]
    fn directory_sync_is_identity_bound_and_rejects_drift() {
        let scratch = Scratch::new("directory-sync");
        let handle = pin_directory(&scratch.0).unwrap();
        let digest = codevalanche_sha256::sha256_hex(identity(&handle, true).unwrap().as_bytes());
        drop(handle);
        sync_existing_directory(&scratch.0.to_string_lossy(), &digest).unwrap();
        assert_eq!(
            sync_existing_directory(&scratch.0.to_string_lossy(), &"0".repeat(64)).unwrap_err(),
            "directory_identity_changed",
        );
    }
}
