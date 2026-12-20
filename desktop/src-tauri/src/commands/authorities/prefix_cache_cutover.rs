//! Tauri-owned request leases for the migrated local prefix cache.
//!
//! The lease digest is evidence about bytes Tauri created under the provisioned
//! owner-only marker tree. It is not a caller-selected 64-hex claim.

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use super::update_backend_operations::PrefixCacheAdmissionContext;

const LEASE_SCHEMA: &str = "codevalanche.prefix-cache-request-lease/v1";
const MAX_LEASE_BYTES: usize = 16 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LeaseDocument<'a> {
    schema: &'static str,
    generation: &'a str,
    migration_receipt_sha256: &'a str,
    operation_id: &'a str,
    request_lease_id: &'a str,
    cache_root_identity_sha256: &'a str,
    package_identity_sha256: &'a str,
    protocol_sha256: &'a str,
    anchor_identity_sha256: &'a str,
}

struct LeaseRecord {
    request_sha256: String,
    lease_id: String,
    lease_digest: String,
    lease_path: PathBuf,
    response: Value,
    settlement: Option<(String, Value)>,
}

#[derive(Default)]
pub(crate) struct PrefixCacheLeaseStore {
    records: BTreeMap<(String, String), LeaseRecord>,
}

impl PrefixCacheLeaseStore {
    pub fn issue(&mut self, context: &PrefixCacheAdmissionContext) -> Value {
        let request_sha256 = hex_digest(&serde_json::to_vec(&(
            "codevalanche.prefix_cache_lease_request.v1",
            &context.generation,
            &context.migration_receipt_sha256,
            &context.operation_id,
            &context.cache_root_identity_sha256,
            &context.package_identity_sha256,
            &context.protocol_sha256,
            &context.anchor_identity_sha256,
            &context.lease_directory,
        )).expect("closed lease request serializes"));
        let key = (context.generation.clone(), context.operation_id.clone());
        if let Some(existing) = self.records.get(&key) {
            return if existing.request_sha256 == request_sha256 {
                if verify_file(&existing.lease_path, &existing.lease_digest) {
                    existing.response.clone()
                } else {
                    refusal("prefix_cache_lease_file_invalid")
                }
            } else {
                refusal("prefix_cache_lease_replay_conflict")
            };
        }
        let lease_id = uuid_from_digest(&request_sha256);
        let document = LeaseDocument {
            schema: LEASE_SCHEMA,
            generation: &context.generation,
            migration_receipt_sha256: &context.migration_receipt_sha256,
            operation_id: &context.operation_id,
            request_lease_id: &lease_id,
            cache_root_identity_sha256: &context.cache_root_identity_sha256,
            package_identity_sha256: &context.package_identity_sha256,
            protocol_sha256: &context.protocol_sha256,
            anchor_identity_sha256: &context.anchor_identity_sha256,
        };
        let bytes = match serde_json::to_vec(&document) {
            Ok(bytes) if !bytes.is_empty() && bytes.len() <= MAX_LEASE_BYTES => bytes,
            _ => return refusal("prefix_cache_lease_document_invalid"),
        };
        let lease_digest = hex_digest(&bytes);
        let lease_path = context.lease_directory.join(format!("{lease_id}.json"));
        if let Err(error) = write_lease(&context.lease_directory, &lease_path, &bytes) {
            return json!({"ok":false,"error":error});
        }
        let response = json!({
            "ok":true,
            "generation":context.generation,
            "operationId":context.operation_id,
            "migrationReceiptSha256":context.migration_receipt_sha256,
            "requestLeaseId":lease_id,
            "requestLeaseDigest":lease_digest,
        });
        self.records.insert(key, LeaseRecord {
            request_sha256,
            lease_id,
            lease_digest,
            lease_path,
            response: response.clone(),
            settlement: None,
        });
        response
    }

    pub fn settle(&mut self, generation: &str, operation_id: &str, lease_id: &str,
        lease_digest: &str, transaction_receipt_sha256: &str) -> Value {
        let Some(record) = self.records.get_mut(&(generation.to_owned(), operation_id.to_owned()))
            else { return refusal("prefix_cache_lease_missing"); };
        if record.lease_id != lease_id || record.lease_digest != lease_digest {
            return refusal("prefix_cache_lease_mismatch");
        }
        if !is_digest(transaction_receipt_sha256) {
            return refusal("prefix_cache_transaction_receipt_invalid");
        }
        if !verify_file(&record.lease_path, &record.lease_digest) {
            return refusal("prefix_cache_lease_file_invalid");
        }
        if let Some((digest, response)) = &record.settlement {
            return if digest == transaction_receipt_sha256 { response.clone() }
                else { refusal("prefix_cache_lease_settlement_conflict") };
        }
        let response = json!({"ok":true,"generation":generation,"operationId":operation_id,
            "requestLeaseId":lease_id,"requestLeaseDigest":lease_digest,
            "transactionReceiptSha256":transaction_receipt_sha256,"settled":true});
        record.settlement = Some((transaction_receipt_sha256.to_owned(), response.clone()));
        response
    }
}

fn write_lease(directory: &Path, path: &Path, bytes: &[u8]) -> Result<(), &'static str> {
    std::fs::create_dir_all(directory).map_err(|_| "prefix_cache_lease_directory_failed")?;
    super::private_acl::secure_private_path(directory, true)
        .map_err(|_| "prefix_cache_lease_acl_failed")?;
    match codevalanche_fs_journal::atomic::create_new_file(path, bytes) {
        Ok(()) => {
            super::private_acl::secure_private_path(path, false)
                .map_err(|_| "prefix_cache_lease_acl_failed")?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            if std::fs::read(path).ok().as_deref() != Some(bytes) {
                return Err("prefix_cache_lease_replay_conflict");
            }
        }
        Err(_) => return Err("prefix_cache_lease_write_failed"),
    }
    let readback = std::fs::read(path).map_err(|_| "prefix_cache_lease_readback_failed")?;
    if readback != bytes { return Err("prefix_cache_lease_readback_mismatch"); }
    sync_directory(directory)?;
    Ok(())
}

#[cfg(windows)]
fn sync_directory(path: &Path) -> Result<(), &'static str> {
    use std::os::windows::ffi::OsStrExt;
    let mut wide = path.as_os_str().encode_wide().collect::<Vec<_>>(); wide.push(0);
    let handle = unsafe { CreateFileW(wide.as_ptr(), 0x8000_0000 | 0x4000_0000, 0x1 | 0x2, std::ptr::null_mut(),
        3, 0x0200_0000 | 0x0020_0000, std::ptr::null_mut()) };
    if handle == INVALID_HANDLE_VALUE { return Err("prefix_cache_lease_directory_open_failed"); }
    let flushed = unsafe { FlushFileBuffers(handle) } != 0;
    unsafe { CloseHandle(handle); }
    if flushed { Ok(()) } else { Err("prefix_cache_lease_directory_sync_failed") }
}

#[cfg(not(windows))]
fn sync_directory(_path: &Path) -> Result<(), &'static str> {
    Err("prefix_cache_lease_unsupported")
}

fn hex_digest(bytes: &[u8]) -> String { format!("{:x}", Sha256::digest(bytes)) }
fn uuid_from_digest(digest: &str) -> String {
    let mut raw = digest.as_bytes()[..32].to_vec();
    raw[12] = b'4';
    raw[16] = b'8';
    let text = String::from_utf8(raw).expect("hex is utf8");
    format!("{}-{}-{}-{}-{}", &text[..8], &text[8..12], &text[12..16], &text[16..20], &text[20..])
}
fn verify_file(path: &Path, expected_digest: &str) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|metadata|
        metadata.is_file() && !metadata.file_type().is_symlink() && metadata.len() <= MAX_LEASE_BYTES as u64)
        && std::fs::read(path).is_ok_and(|bytes| hex_digest(&bytes) == expected_digest)
}
fn is_digest(value: &str) -> bool { value.len() == 64 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) }
fn refusal(error: &str) -> Value { json!({"ok":false,"error":error}) }

#[cfg(windows)]
const INVALID_HANDLE_VALUE: *mut core::ffi::c_void = -1isize as *mut core::ffi::c_void;
#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileW(name: *const u16, access: u32, share: u32, security: *mut core::ffi::c_void,
        creation: u32, flags: u32, template: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    fn FlushFileBuffers(file: *mut core::ffi::c_void) -> i32;
    fn CloseHandle(handle: *mut core::ffi::c_void) -> i32;
}
