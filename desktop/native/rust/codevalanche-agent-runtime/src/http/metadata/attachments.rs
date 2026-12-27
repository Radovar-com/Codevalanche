//! Response header construction for verified attachment bytes.
use super::attachments_expiry::{expire_unreferenced, remove_quiet_empty_batches};
pub use super::attachments_expiry::collect_expired;
use std::collections::BTreeMap;

pub(in crate::http) mod read_contract;
pub(in crate::http) mod upload_contract;

pub(super) const ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;
pub(super) const BATCH_COUNT: usize = 12;
pub(super) const BATCH_BYTES: usize = 96;
pub(super) const FILE_NAME_UTF16: usize = 240;
pub(super) const IDENTIFIER_MAX: usize = 512;
pub(super) const ROOT_MAX: usize = 4096;
pub(super) const FILE_NAME_MAX: usize = 1024;
pub(super) const MIME_MAX: usize = 256;
pub(super) const MISSING_FIELDS: &str = "missing_attachment_fields";
pub(super) const READ_FAILED: &str = "attachment_read_failed";
const SUMMARY: [&str; 6] = ["id", "batchId", "fileName", "mimeType", "sizeBytes", "kind"];


pub fn asset_headers(
    name: &str,
    mime: &str,
    length: usize,
    destination: Option<&str>,
) -> BTreeMap<String, String> {
    let essence = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let dest = destination.unwrap_or("").trim().to_ascii_lowercase();
    let disposition = if matches!(essence.as_str(), "image/svg+xml" | "application/svg+xml")
        && !matches!(dest.as_str(), "image" | "iframe")
    {
        "attachment"
    } else {
        "inline"
    };
    let mut encoded = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{b:02X}"));
        }
    }
    BTreeMap::from([
        ("Cache-Control".into(), "private, max-age=300".into()),
        ("Content-Security-Policy".into(), "default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'".into()),
        ("Content-Disposition".into(), format!("{disposition}; filename*=UTF-8''{encoded}")),
        ("Content-Length".into(), length.to_string()),
        ("Content-Type".into(), mime.into()),
        ("X-Content-Type-Options".into(), "nosniff".into()),
    ])
}

/// Narrow integrity owner for the existing attachment MIME/base64 contract.
/// It does not resolve workspaces or perform storage operations.
pub trait AttachmentIntegrity: Send + Sync {
    fn normalize(
        &self,
        file_name: &str,
        mime_type: &str,
        base64: &str,
    ) -> Result<ValidatedAttachment, AttachmentError>;
    fn verify(&self, file_name: &str, mime_type: &str, bytes: &[u8])
        -> Result<(), AttachmentError>;
}
pub struct ValidatedAttachment {
    pub file_name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}
#[derive(Debug, Clone)]
pub struct AttachmentError {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}
impl AttachmentError {
    pub(super) fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }
}

fn check_restored(
    ctx: &codevalanche_projects::ProjectsContext,
    root: &std::path::Path,
    wid: &str,
    rows: &[serde_json::Value],
) -> Result<(), AttachmentError> {
    codevalanche_projects::registry::check_restored_attachments(ctx, root, wid, rows, || {
        super::attachments_expiry::queue_attachment_references(root).map(|ids| ids.into_iter().collect())
    })
    .map_err(|_| AttachmentError::new(404, "attachment_not_found", super::service::ATTACHMENT_NOT_FOUND))
}

/// Phone asset reading from a canonical FN1 metadata root. It never follows a
/// stored path outside that root and rechecks MIME on the actual bytes.
pub fn read_asset(
    ctx: &codevalanche_projects::ProjectsContext,
    root: &std::path::Path,
    workspace_id: &str,
    id: &str,
    integrity: &dyn AttachmentIntegrity,
) -> Result<(serde_json::Value, Vec<u8>), AttachmentError> {
    use codevalanche_projects::fs::{checked_path, read_json};
    let index =
        checked_path(root, ".creator/chat-attachments/index.json", false).map_err(|_| {
            AttachmentError::new(
                500,
                "parse_error",
                "Chat attachment index could not be parsed.",
            )
        })?;
    if !index.exists() {
        return Err(AttachmentError::new(
            404,
            "attachment_not_found",
            format!("Chat attachment {id} was not found."),
        ));
    }
    let lease = codevalanche_projects::files::lease::DirectoryLease::ledger(
        ctx,
        root,
        ".creator/chat-attachments/index.json.lock",
        "codevalanche_workspace_ledger_lock_timeout",
    )
    .map_err(|_| {
        AttachmentError::new(
            500,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    })?;
    let mut document = read_json(&index).map_err(|_| {
        AttachmentError::new(
            400,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    })?;
    validate_index(&mut document, workspace_id)?;
    let row = document["attachments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == id)
        .ok_or_else(|| {
            AttachmentError::new(
                404,
                "attachment_not_found",
                format!("Chat attachment {id} was not found."),
            )
        })?;
    check_restored(ctx, root, workspace_id, std::slice::from_ref(row))?;
    let field = |name: &str| {
        row[name].as_str().ok_or_else(|| {
            AttachmentError::new(
                400,
                "parse_error",
                "Chat attachment index could not be parsed.",
            )
        })
    };
    let stored = field("assetRelativePath")?.trim().replace('\\', "/");
    let relative = if stored == ".creator" || stored.starts_with(".creator/") {
        stored
    } else {
        format!(".creator/{stored}")
    };
    let path = checked_path(root, &relative, false).map_err(|_| {
        AttachmentError::new(400, "invalid_attachment", "Workspace path is not allowed.")
    })?;
    let metadata = std::fs::metadata(&path).map_err(|_| {
        AttachmentError::new(
            404,
            "attachment_not_found",
            "Chat attachment asset is missing.",
        )
    })?;
    if metadata.len() > 13_981_018 {
        return Err(AttachmentError::new(
            400,
            "invalid_attachment",
            "Attachment asset exceeds the model request payload safety limit.",
        ));
    }
    let source = std::fs::read_to_string(path).map_err(|_| {
        AttachmentError::new(
            404,
            "attachment_not_found",
            "Chat attachment asset is missing.",
        )
    })?;
    let bytes = codevalanche_projects::registry::decode_attachment_content(&source)
        .map_err(map_integrity_error)?;
    integrity.verify(field("fileName")?, field("mimeType")?, &bytes)?;
    lease
        .check()
        .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment lock was lost."))?;
    let mut summary = serde_json::Map::new();
    for key in SUMMARY {
        summary.insert(key.into(), row[key].clone());
    }
    Ok((serde_json::Value::Object(summary), bytes))
}

/// Capture immutable, authorized material in the existing v1 snapshot shape.
/// The caller supplies bytes read from the canonical store and must arrange the
/// writer-owned proof and durable checkpoint before dispatch.
pub fn capture_snapshot(
    scope: &serde_json::Value,
    files: &[(serde_json::Value, Vec<u8>)],
    integrity: &dyn AttachmentIntegrity,
) -> Result<serde_json::Value, AttachmentError> {
    use serde_json::{json, Map, Value};
    use sha2::{Digest, Sha256};
    let mut captured_scope = Map::new();
    for key in [
        "tenantId",
        "userId",
        "workspaceId",
        "conversationId",
        "runId",
        "messageId",
        "batchId",
        "driverId",
        "modelId",
        "connectionId",
        "harnessId",
        "harnessConnectionId",
    ] {
        let value = scope.get(key).ok_or_else(|| {
            AttachmentError::new(400, "attachment_scope_invalid", "attachment_scope_invalid")
        })?;
        // No model is what "Automatic" says; it is bound as that, never as any model.
        if matches!(key, "harnessConnectionId" | "modelId") && value.is_null() {
            captured_scope.insert(key.into(), Value::Null);
            continue;
        }
        let text = value
            .as_str()
            .filter(|s| !s.is_empty() && s.trim() == *s && s.encode_utf16().count() <= 512)
            .ok_or_else(|| {
                AttachmentError::new(400, "attachment_scope_invalid", "attachment_scope_invalid")
            })?;
        captured_scope.insert(key.into(), json!(text));
    }
    if files.is_empty() || files.len() > 12 {
        return Err(AttachmentError::new(
            400,
            "attachment_ids_invalid",
            "attachment_ids_invalid",
        ));
    }
    let mut seen = std::collections::HashSet::new();
    let mut references = Vec::new();
    for (row, bytes) in files {
        let id = row["id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.trim() == *s && s.encode_utf16().count() <= 96)
            .ok_or_else(|| {
                AttachmentError::new(400, "attachment_ids_invalid", "attachment_ids_invalid")
            })?;
        if !seen.insert(id.to_owned()) || row["batchId"] != captured_scope["batchId"] {
            return Err(AttachmentError::new(
                400,
                "attachment_reference_mismatch",
                "attachment_reference_mismatch",
            ));
        }
        let name = row["fileName"].as_str().ok_or_else(|| {
            AttachmentError::new(
                400,
                "attachment_reference_mismatch",
                "attachment_reference_mismatch",
            )
        })?;
        let mime = row["mimeType"].as_str().ok_or_else(|| {
            AttachmentError::new(
                400,
                "attachment_reference_mismatch",
                "attachment_reference_mismatch",
            )
        })?;
        let kind = if mime.starts_with("image/") && !mime.contains("svg") {
            "image"
        } else {
            "document"
        };
        if row["kind"] != kind || bytes.len() > ATTACHMENT_BYTES {
            return Err(AttachmentError::new(
                400,
                "attachment_reference_mismatch",
                "attachment_reference_mismatch",
            ));
        }
        integrity.verify(name, mime, bytes)?;
        references.push(json!({"id":id,"batchId":row["batchId"],"fileName":name,"mimeType":mime,"kind":kind,"sizeBytes":bytes.len(),"sha256":format!("{:x}",Sha256::digest(bytes))}));
    }
    let mut snapshot = json!({"format":"codevalanche.accepted_attachments.v1","scope":Value::Object(captured_scope),"attachments":references});
    let digest = format!(
        "{:x}",
        Sha256::digest(codevalanche_projects::fs::json_stringify(&snapshot, false).as_bytes())
    );
    snapshot["digest"] = json!(digest);
    Ok(snapshot)
}

/// Reuses FN1's existing MIME/signature and base64 validation authority.
pub struct NativeAttachmentIntegrity;
impl AttachmentIntegrity for NativeAttachmentIntegrity {
    fn normalize(
        &self,
        file_name: &str,
        mime_type: &str,
        base64: &str,
    ) -> Result<ValidatedAttachment, AttachmentError> {
        let cleaned = file_name.trim().replace('\\', "/");
        let name = cleaned.rsplit('/').next().unwrap_or("");
        if name.is_empty() || name == "." || name == ".." {
            return Err(AttachmentError::new(
                400,
                "invalid_attachment",
                "Attachment file name is required.",
            ));
        }
        // A UTF-16 slice cannot be represented by Rust when it splits a pair;
        // reject that malformed name rather than producing different bytes.
        let mut units = 0;
        let mut end = 0;
        for (i, c) in name.char_indices() {
            let next = units + c.len_utf16();
            if next > FILE_NAME_UTF16 {
                break;
            }
            units = next;
            end = i + c.len_utf8();
        }
        let name = &name[..end];
        let mime = mime_type
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if !matches!(
            mime.as_str(),
            "image/png"
                | "image/jpeg"
                | "image/webp"
                | "application/pdf"
                | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                | "image/svg+xml"
                | "application/svg+xml"
                | "text/plain"
                | "text/markdown"
                | "text/x-markdown"
                | "application/markdown"
                | "application/json"
        ) {
            return Err(AttachmentError::new(400,"invalid_attachment","Studio chat attachments support PNG, JPEG, WebP, SVG, PDF, DOCX, TXT, JSON, and Markdown files."));
        }
        let bytes = codevalanche_projects::registry::decode_attachment_content(base64)
            .map_err(map_integrity_error)?;
        if bytes.is_empty() {
            return Err(AttachmentError::new(
                400,
                "invalid_attachment",
                "Attachment content cannot be empty.",
            ));
        }
        if bytes.len() > ATTACHMENT_BYTES {
            return Err(AttachmentError::new(
                400,
                "invalid_attachment",
                "Attachment is too large. Keep files under 10 MB.",
            ));
        }
        self.verify(name, &mime, &bytes)?;
        Ok(ValidatedAttachment {
            file_name: name.to_owned(),
            mime_type: mime,
            bytes,
        })
    }
    fn verify(&self, name: &str, mime: &str, bytes: &[u8]) -> Result<(), AttachmentError> {
        codevalanche_projects::registry::validate_attachment_integrity(name, mime, bytes)
            .map_err(map_integrity_error)
    }
}
fn map_integrity_error(error: codevalanche_projects::ProjectsError) -> AttachmentError {
    let code = match error.code.as_str() {
        "attachment_mime_extension_mismatch" => "attachment_mime_extension_mismatch",
        _ => "invalid_attachment",
    };
    AttachmentError::new(400, code, error.message)
}

/// Store a validated phone upload under the existing workspace attachment
/// ledger. `ctx` is the trusted FN1 context; `root` is its resolved metadata root.
pub fn upload(
    ctx: &codevalanche_projects::ProjectsContext,
    root: &std::path::Path,
    workspace_id: &str,
    batch_id: &str,
    file_name: &str,
    mime_type: &str,
    base64: &str,
    integrity: &dyn AttachmentIntegrity,
) -> Result<serde_json::Value, AttachmentError> {
    use base64::Engine;
    use codevalanche_projects::{files::lease::DirectoryLease, fs};
    use serde_json::json;
    let batch = batch_id.trim();
    if batch.is_empty()
        || batch.len() > BATCH_BYTES
        || !batch
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err(AttachmentError::new(
            400,
            "invalid_attachment",
            "Attachment batch id is invalid.",
        ));
    }
    let item = integrity.normalize(file_name, mime_type, base64)?;
    let now = ctx.timestamp().map_err(|_| {
        AttachmentError::new(
            500,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    })?;
    let lease = DirectoryLease::ledger(
        ctx,
        root,
        ".creator/chat-attachments/index.json.lock",
        "codevalanche_workspace_ledger_lock_timeout",
    )
    .map_err(|_| {
        AttachmentError::new(
            500,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    })?;
    let index_path =
        fs::checked_path(root, ".creator/chat-attachments/index.json", true).map_err(|_| {
            AttachmentError::new(
                500,
                "parse_error",
                "Chat attachment index could not be parsed.",
            )
        })?;
    let mut index = if index_path.exists() {
        fs::read_json(&index_path).map_err(|_| {
            AttachmentError::new(
                400,
                "parse_error",
                "Chat attachment index could not be parsed.",
            )
        })?
    } else {
        json!({"version":1,"workspaceId":workspace_id,"attachments":[],"updatedAt":now})
    };
    validate_index(&mut index, workspace_id)?;
    let rows = index["attachments"].as_array_mut().unwrap();
    lease
        .check()
        .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment lock was lost."))?;
    let expired = expire_unreferenced(root, rows, &now)?;
    if expired {
        let rows = index["attachments"].as_array_mut().unwrap();
        let mut seen = std::collections::HashSet::new();
        rows.reverse();
        rows.retain(|entry| seen.insert(entry["id"].as_str().unwrap().to_owned()));
        rows.reverse();
        index["updatedAt"] = json!(now);
        lease
            .check()
            .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment lock was lost."))?;
        fs::write_json(&index_path, &index).map_err(|_| {
            AttachmentError::new(500, "parse_error", "Attachment index write failed.")
        })?;
    }
    remove_quiet_empty_batches(root, &now);
    let rows = index["attachments"].as_array_mut().unwrap();
    if rows
        .iter()
        .filter(|row| row["batchId"] == batch && row["consumedAt"].is_null())
        .count()
        >= BATCH_COUNT
    {
        return Err(AttachmentError::new(
            400,
            "invalid_attachment",
            "A chat prompt can include at most 12 attachments.",
        ));
    }
    let mut uuid: [u8; 16] = rand::random();
    uuid[6] = (uuid[6] & 0x0f) | 0x40;
    uuid[8] = (uuid[8] & 0x3f) | 0x80;
    let hex = uuid.iter().map(|b| format!("{b:02x}")).collect::<String>();
    let id = format!(
        "cwaa_{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    );
    let lower = item.file_name.to_lowercase();
    let safe = regex::Regex::new(r"[^a-z0-9._-]+")
        .unwrap()
        .replace_all(&lower, "-");
    let safe = safe.trim_matches('-').chars().take(120).collect::<String>();
    let safe = if safe.is_empty() {
        "image"
    } else {
        safe.as_str()
    };
    let relative = format!(".creator/chat-attachments/{batch}/{id}-{safe}.b64");
    let kind = if item.mime_type.starts_with("image/") && !item.mime_type.contains("svg") {
        "image"
    } else {
        "document"
    };
    let row = json!({"id":id,"batchId":batch,"runId":null,"fileName":item.file_name,"mimeType":item.mime_type,"sizeBytes":item.bytes.len(),"assetRelativePath":relative,"kind":kind,"createdAt":now,"consumedAt":null});
    let path = fs::checked_path(root, &relative, true).map_err(|_| {
        AttachmentError::new(400, "invalid_attachment", "Workspace path is not allowed.")
    })?;
    let payload = format!(
        "{}\n",
        base64::engine::general_purpose::STANDARD.encode(&item.bytes)
    );
    fs::write_atomic(&path, payload.as_bytes())
        .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment write failed."))?;
    rows.push(row.clone());
    // The shared ledger retains the last occurrence of each id, in last-occurrence order.
    let mut seen = std::collections::HashSet::new();
    rows.reverse();
    rows.retain(|entry| seen.insert(entry["id"].as_str().unwrap().to_owned()));
    rows.reverse();
    index["updatedAt"] = json!(now);
    lease
        .check()
        .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment lock was lost."))?;
    fs::write_json(&index_path, &index)
        .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment index write failed."))?;
    // The index is already durable: a cleanup failure cannot turn the
    // completed upload into a pre-commit refusal and invite a duplicate.
    let _ = lease.finish_classified();
    let mut summary = serde_json::Map::new();
    for key in SUMMARY {
        summary.insert(key.into(), row[key].clone());
    }
    Ok(serde_json::Value::Object(summary))
}

pub(super) fn validate_index(
    document: &mut serde_json::Value,
    workspace_id: &str,
) -> Result<(), AttachmentError> {
    // The document's own shape first (its schema: a non-empty workspace id, the
    // version, a stamp, well-formed rows); only a well-formed index of another
    // project is a mismatch, with Node's own sentence.
    if document["version"] != 1
        || !document["workspaceId"].as_str().is_some_and(|id| !id.is_empty())
        || chrono::DateTime::parse_from_rfc3339(document["updatedAt"].as_str().unwrap_or(""))
            .is_err()
    {
        return Err(AttachmentError::new(
            400,
            "parse_error",
            "Chat attachment index could not be parsed.",
        ));
    }
    let rows = document["attachments"].as_array_mut().ok_or_else(|| {
        AttachmentError::new(
            400,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    })?;
    for row in rows {
        let fail = || {
            AttachmentError::new(
                400,
                "parse_error",
                "Chat attachment index could not be parsed.",
            )
        };
        let object = row.as_object_mut().ok_or_else(fail)?;
        for key in [
            "id",
            "batchId",
            "fileName",
            "mimeType",
            "assetRelativePath",
            "kind",
            "createdAt",
        ] {
            if !object
                .get(key)
                .and_then(serde_json::Value::as_str)
                .is_some_and(|v| !v.is_empty())
            {
                return Err(fail());
            }
        }
        if object["fileName"].as_str().unwrap().encode_utf16().count() > 240
            || object["mimeType"].as_str().unwrap().encode_utf16().count() > 160
            || !matches!(object["kind"].as_str(), Some("image" | "document"))
            || object["sizeBytes"].as_u64().is_none()
            || chrono::DateTime::parse_from_rfc3339(object["createdAt"].as_str().unwrap()).is_err()
        {
            return Err(fail());
        }
        for key in ["runId", "consumedAt"] {
            object.entry(key).or_insert(serde_json::Value::Null);
        }
        if !(object["runId"].is_null() || object["runId"].as_str().is_some_and(|s| !s.is_empty()))
            || !(object["consumedAt"].is_null()
                || object["consumedAt"]
                    .as_str()
                    .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok()))
        {
            return Err(fail());
        }
        if let Some(hold) = object.get("acceptedSnapshotHold") {
            let digest = hold["digest"].as_str().unwrap_or("");
            if digest.len() != 64
                || !digest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || !hold["runId"].as_str().is_some_and(|s| !s.is_empty())
            {
                return Err(fail());
            }
        }
    }
    if document["workspaceId"] != workspace_id {
        return Err(AttachmentError::new(
            400,
            "parse_error",
            "Chat attachment index workspace mismatch.",
        ));
    }
    Ok(())
}

/// Select all material under one incumbent ledger lease, bind it to the run and
/// batch, and optionally install the existing accepted-snapshot retention hold.
/// `expected` is the captured snapshot's references, never caller-supplied proof.
pub fn resolve_material(
    ctx: &codevalanche_projects::ProjectsContext,
    root: &std::path::Path,
    workspace_id: &str,
    batch_id: &str,
    run_id: &str,
    ids: &[String],
    expected: Option<&[serde_json::Value]>,
    hold_digest: Option<&str>,
    integrity: &dyn AttachmentIntegrity,
) -> Result<Vec<(serde_json::Value, Vec<u8>)>, AttachmentError> {
    use codevalanche_projects::{files::lease::DirectoryLease, fs};
    use sha2::{Digest, Sha256};
    let invalid = || {
        AttachmentError::new(
            400,
            "invalid_attachment",
            "Accepted snapshot retention requires exact material constraints.",
        )
    };
    if hold_digest.is_some_and(|s| {
        s.len() != 64
            || !s
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }) || (hold_digest.is_some() && expected.is_none())
    {
        return Err(invalid());
    }
    let mut seen = std::collections::HashSet::new();
    let ids: Vec<&str> = ids
        .iter()
        .filter_map(|s| {
            if seen.insert(s.clone()) {
                Some(s.as_str())
            } else {
                None
            }
        })
        .collect();
    if ids.is_empty() {
        if expected.is_some_and(|x| !x.is_empty()) {
            return Err(invalid());
        }
        return Ok(Vec::new());
    }
    if ids.len() > 12
        || run_id.trim().is_empty()
        || batch_id.is_empty()
        || batch_id.len() > 96
        || !batch_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err(invalid());
    }
    let lease = DirectoryLease::ledger(
        ctx,
        root,
        ".creator/chat-attachments/index.json.lock",
        "codevalanche_workspace_ledger_lock_timeout",
    )
    .map_err(|_| invalid())?;
    let index_path = fs::checked_path(
        root,
        ".creator/chat-attachments/index.json",
        hold_digest.is_some(),
    )
    .map_err(|_| invalid())?;
    if !index_path.exists() {
        return Err(AttachmentError::new(
            404,
            "attachment_not_found",
            format!("Chat attachment {} was not found.", ids[0]),
        ));
    }
    let mut index = fs::read_json(&index_path).map_err(|_| invalid())?;
    validate_index(&mut index, workspace_id)?;
    let selected = select_material_rows(
        index["attachments"].as_array().unwrap(),
        &ids,
        batch_id,
        run_id,
    )?;
    check_restored(ctx, root, workspace_id, &selected)?;
    let mut resolved = Vec::new();
    for row in &selected {
        let stored = row["assetRelativePath"]
            .as_str()
            .unwrap()
            .trim()
            .replace('\\', "/");
        let relative = if stored == ".creator" || stored.starts_with(".creator/") {
            stored
        } else {
            format!(".creator/{stored}")
        };
        let path = fs::checked_path(root, &relative, false).map_err(|_| invalid())?;
        let meta = std::fs::metadata(&path).map_err(|_| {
            AttachmentError::new(
                404,
                "attachment_not_found",
                "Chat attachment asset is missing.",
            )
        })?;
        if meta.len() > 13_981_018 {
            return Err(invalid());
        }
        let data = std::fs::read_to_string(path).map_err(|_| {
            AttachmentError::new(
                404,
                "attachment_not_found",
                "Chat attachment asset is missing.",
            )
        })?;
        let bytes = codevalanche_projects::registry::decode_attachment_content(&data)
            .map_err(map_integrity_error)?;
        if bytes.len() > ATTACHMENT_BYTES {
            return Err(invalid());
        }
        integrity.verify(
            row["fileName"].as_str().unwrap(),
            row["mimeType"].as_str().unwrap(),
            &bytes,
        )?;
        resolved.push((row.clone(), bytes));
    }
    if let Some(expected) = expected {
        if expected.len() != resolved.len() {
            return Err(AttachmentError::new(
                400,
                "invalid_attachment",
                "Accepted attachment material changed.",
            ));
        }
        let by_id: std::collections::HashMap<&str, &serde_json::Value> = expected
            .iter()
            .filter_map(|v| v["id"].as_str().map(|id| (id, v)))
            .collect();
        if by_id.len() != expected.len() {
            return Err(AttachmentError::new(
                400,
                "invalid_attachment",
                "Accepted attachment material changed.",
            ));
        }
        for (row, bytes) in &resolved {
            let reference = by_id.get(row["id"].as_str().unwrap()).ok_or_else(|| {
                AttachmentError::new(
                    400,
                    "invalid_attachment",
                    "Accepted attachment material changed.",
                )
            })?;
            if ["id", "batchId", "fileName", "mimeType", "kind", "sizeBytes"]
                .iter()
                .any(|k| row[*k] != reference[*k])
                || reference["sizeBytes"].as_u64() != Some(bytes.len() as u64)
                || reference["sha256"].as_str() != Some(&format!("{:x}", Sha256::digest(bytes)))
            {
                return Err(AttachmentError::new(
                    400,
                    "invalid_attachment",
                    "Accepted attachment material changed.",
                ));
            }
        }
    }
    lease.check().map_err(|_| invalid())?;
    if let Some(digest) = hold_digest {
        for row in index["attachments"].as_array_mut().unwrap() {
            if ids.iter().any(|id| row["id"] == *id) && row.get("acceptedSnapshotHold").is_none() {
                row["acceptedSnapshotHold"] = serde_json::json!({"digest":digest,"runId":run_id});
            }
        }
        index["updatedAt"] = serde_json::json!(ctx.timestamp().map_err(|_| invalid())?);
        fs::write_json(&index_path, &index).map_err(|_| invalid())?;
    }
    // Once a hold was written, report the completed operation even if lock
    // cleanup fails. For a read-only resolution the bytes are already captured.
    let _ = lease.finish_classified();
    Ok(resolved)
}

fn select_material_rows(
    rows: &[serde_json::Value],
    ids: &[&str],
    batch: &str,
    run: &str,
) -> Result<Vec<serde_json::Value>, AttachmentError> {
    let mut selected = Vec::new();
    for id in ids {
        let row = rows.iter().rev().find(|r| r["id"] == *id).ok_or_else(|| {
            AttachmentError::new(
                404,
                "attachment_not_found",
                format!("Chat attachment {id} was not found."),
            )
        })?;
        if !batch.is_empty() && row["batchId"] != batch {
            return Err(AttachmentError::new(
                404,
                "attachment_not_found",
                format!("Chat attachment {id} does not belong to this prompt batch."),
            ));
        }
        if !row["runId"].is_null() && row["runId"] != run && row["batchId"] != batch {
            return Err(AttachmentError::new(
                409,
                "attachment_already_consumed",
                format!("Chat attachment {id} was already submitted with another run."),
            ));
        }
        selected.push(row.clone());
    }
    Ok(selected)
}
/// Checks selection and modality metadata without opening any attachment asset.
pub fn read_material_summaries(
    ctx: &codevalanche_projects::ProjectsContext,
    root: &std::path::Path,
    workspace_id: &str,
    batch_id: &str,
    run_id: &str,
    ids: &[String],
) -> Result<Vec<serde_json::Value>, AttachmentError> {
    use codevalanche_projects::{files::lease::DirectoryLease, fs};
    let mut seen = std::collections::HashSet::new();
    let ids: Vec<&str> = ids
        .iter()
        .filter_map(|s| {
            if seen.insert(s.clone()) {
                Some(s.as_str())
            } else {
                None
            }
        })
        .collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    if ids.len() > 12 {
        return Err(AttachmentError::new(
            400,
            "invalid_attachment",
            "A chat prompt can include at most 12 attachments.",
        ));
    }
    if run_id.trim().is_empty() {
        return Err(AttachmentError::new(
            400,
            "invalid_attachment",
            "Native attachment resolution requires a run id.",
        ));
    }
    if !batch_id.is_empty()
        && (batch_id.len() > 96
            || !batch_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'))
    {
        return Err(AttachmentError::new(
            400,
            "invalid_attachment",
            "Attachment batch id is invalid.",
        ));
    }
    let lease = DirectoryLease::ledger(
        ctx,
        root,
        ".creator/chat-attachments/index.json.lock",
        "codevalanche_workspace_ledger_lock_timeout",
    )
    .map_err(|_| {
        AttachmentError::new(
            500,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    })?;
    let path =
        fs::checked_path(root, ".creator/chat-attachments/index.json", false).map_err(|_| {
            AttachmentError::new(
                400,
                "parse_error",
                "Chat attachment index could not be parsed.",
            )
        })?;
    if !path.exists() {
        return Err(AttachmentError::new(
            404,
            "attachment_not_found",
            format!("Chat attachment {} was not found.", ids[0]),
        ));
    }
    let mut document = fs::read_json(&path).map_err(|_| {
        AttachmentError::new(
            400,
            "parse_error",
            "Chat attachment index could not be parsed.",
        )
    })?;
    validate_index(&mut document, workspace_id)?;
    let selected = select_material_rows(
        document["attachments"].as_array().unwrap(),
        &ids,
        batch_id,
        run_id,
    )?;
    check_restored(ctx, root, workspace_id, &selected)?;
    lease
        .check()
        .map_err(|_| AttachmentError::new(500, "parse_error", "Attachment lock was lost."))?;
    let _ = lease.finish_classified();
    Ok(selected
        .into_iter()
        .map(|row| {
            let mut value = serde_json::Map::new();
            for key in SUMMARY {
                value.insert(key.into(), row[key].clone());
            }
            serde_json::Value::Object(value)
        })
        .collect())
}
