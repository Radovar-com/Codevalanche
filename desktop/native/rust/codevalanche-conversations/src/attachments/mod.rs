//! Stored attachment authority and raw-byte transport. PDF bytes remain opaque.
pub(crate) mod disk;
mod generated;
mod native;
mod produced;
use crate::{Context, Error, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
pub use generated::{pick, read_generated, store_generated, store_uploaded};
pub use native::{resolve_for_run, summaries_for_run, ResolvedAttachment};
pub use produced::{parse_range as parse_produced_range, produced_summaries, read_produced, read_produced_range};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};
pub const MAX_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_COUNT: usize = 12;
const BATCH_BYTES: usize = 96;
const FILE_NAME_UTF16: usize = 240;
pub(crate) const INDEX: &str = "chat-attachments/index.json";
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub enum AssetStatus {
    Complete = 200,
    Partial = 206,
}
#[derive(Debug, Clone)]
pub struct Asset {
    pub bytes: Vec<u8>,
    pub headers: BTreeMap<String, String>,
}
fn invalid(message: impl Into<String>) -> Error {
    Error::new(400, "invalid_attachment", message)
}
fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}
fn limit_utf16(s: &str, max: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(max).collect::<Vec<_>>())
}
fn extensions(mime: &str) -> Option<&'static [&'static str]> {
    Some(match mime {
        "image/png" => &["png"],
        "image/jpeg" => &["jpg", "jpeg"],
        "image/webp" => &["webp"],
        "application/pdf" => &["pdf"],
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => &["docx"],
        "image/svg+xml" | "application/svg+xml" => &["svg"],
        "text/plain" => &[
            "txt", "yaml", "yml", "xml", "csv", "log", "ts", "tsx", "js", "jsx", "mjs", "cjs",
            "py", "css", "html", "sql", "toml",
        ],
        "text/markdown" | "text/x-markdown" | "application/markdown" => &["md", "markdown"],
        "application/json" => &["json"],
        _ => return None,
    })
}
pub fn integrity(name: &str, mime: &str, bytes: &[u8]) -> Result<()> {
    let accepted = extensions(mime).ok_or_else(|| {
        invalid(format!(
            "Attachment \"{name}\": type {mime} has no accepted file extension."
        ))
    })?;
    if let Some((_, ext)) = name.rsplit_once('.') {
        let ext = ext.to_lowercase();
        if !ext.is_empty() && !accepted.contains(&ext.as_str()) {
            return Err(Error::new(400,"attachment_mime_extension_mismatch",format!("Attachment \"{name}\": extension .{ext} does not match the declared type {mime}. Expected {}.",accepted.iter().map(|e|format!(".{e}")).collect::<Vec<_>>().join(", "))));
        }
    }
    let valid = match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "application/pdf" => bytes.starts_with(b"%PDF-"),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => {
            [b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08"]
                .iter()
                .any(|s| bytes.starts_with(*s))
        }
        _ => true,
    };
    if !valid {
        return Err(invalid(format!("Attachment \"{name}\": contents are not a valid {mime} file. Upload the original file rather than a renamed copy.")));
    }
    Ok(())
}
fn decode(value: &str) -> Result<Vec<u8>> {
    let trimmed = value.trim();
    let source = if trimmed.starts_with("data:") {
        trimmed.split_once(',').map(|(_, s)| s).unwrap_or(value)
    } else {
        value
    };
    let compact = source
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>();
    if compact.is_empty() {
        return Err(invalid("Attachment content cannot be empty."));
    }
    if compact.len() > MAX_BYTES.div_ceil(3) * 4 + 4 {
        return Err(invalid("Attachment is too large. Keep files under 10 MB."));
    }
    let padding = compact.bytes().rev().take_while(|b| *b == b'=').count();
    if compact.len() % 4 != 0
        || padding > 2
        || !compact[..compact.len() - padding]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    {
        return Err(invalid("Attachment content must be valid base64."));
    }
    // Node accepts nonzero discarded padding bits and re-encodes canonically.
    let config = base64::engine::GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true);
    let bytes = base64::engine::GeneralPurpose::new(&base64::alphabet::STANDARD, config)
        .decode(compact)
        .map_err(|_| invalid("Attachment content must be valid base64."))?;
    if bytes.is_empty() {
        return Err(invalid("Attachment content cannot be empty."));
    }
    if bytes.len() > MAX_BYTES {
        return Err(invalid("Attachment is too large. Keep files under 10 MB."));
    }
    Ok(bytes)
}
fn unreadable_index() -> Error {
    Error::new(500, "parse_error", "Chat attachment index could not be parsed.")
}
pub(crate) fn index(ctx: &Context, wid: &str, root: &Path) -> Result<Value> {
    let value=disk::read_json(root,INDEX).map_err(|_|unreadable_index())?.unwrap_or_else(||json!({"version":1,"workspaceId":wid,"attachments":[],"updatedAt":ctx.now().unwrap_or_default()}));
    if value["workspaceId"] != wid {
        return Err(Error::new(
            500,
            "parse_error",
            "Chat attachment index workspace mismatch.",
        ));
    }
    if value["version"] != 1
        || !value["attachments"].is_array()
        || value["attachments"].as_array().unwrap().iter().any(|v| {
            !v.is_object()
                || text(v, "id").is_empty()
                || text(v, "assetRelativePath").is_empty()
                || text(v, "fileName").is_empty()
                || text(v, "mimeType").is_empty()
                || v["sizeBytes"].as_u64().is_none()
        })
    {
        return Err(unreadable_index());
    }
    Ok(value)
}
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UploadSummary {
    id: String,
    batch_id: String,
    file_name: String,
    mime_type: String,
    size_bytes: usize,
    kind: &'static str,
}

pub fn upload(ctx: &Context, wid: &str, body: &Value) -> Result<Value> {
    Ok(serde_json::to_value(upload_summary(ctx, wid, body)?)?)
}

pub(crate) fn upload_summary(ctx: &Context, wid: &str, body: &Value) -> Result<UploadSummary> {
    let root = ctx.creator_root(wid, "workspace.edit")?;
    let batch = text(body, "batchId").trim();
    if batch.is_empty()
        || batch.len() > BATCH_BYTES
        || !batch
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
    {
        return Err(invalid("Attachment batch id is invalid."));
    }
    let normalized = text(body, "fileName").trim().replace('\\', "/");
    let name = limit_utf16(normalized.rsplit('/').next().unwrap_or(""), FILE_NAME_UTF16);
    if name.is_empty() || name == "." || name == ".." {
        return Err(invalid("Attachment file name is required."));
    }
    let mime = text(body, "mimeType")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if extensions(&mime).is_none() {
        return Err(invalid("Studio chat attachments support PNG, JPEG, WebP, SVG, PDF, DOCX, TXT, JSON, and Markdown files."));
    }
    let bytes = decode(text(body, "contentBase64"))?;
    integrity(&name, &mime, &bytes)?;
    disk::with_ledger_lock(&root, INDEX, || {
        collect_inner(ctx, wid, &root)?;
        let mut doc = index(ctx, wid, &root)?;
        let removed = body["removedAttachmentIds"]
            .as_array()
            .map(|a| a.iter().filter_map(Value::as_str).collect::<BTreeSet<_>>())
            .unwrap_or_default();
        let rows = doc["attachments"]
            .as_array_mut()
            .ok_or_else(unreadable_index)?;
        if rows
            .iter()
            .filter(|a| {
                a["batchId"] == batch
                    && a["consumedAt"].is_null()
                    && !removed.contains(text(a, "id"))
            })
            .count()
            >= MAX_COUNT
        {
            return Err(invalid("A chat prompt can include at most 12 attachments."));
        }
        let id = format!("cwaa_{}", ctx.next_id());
        let now = ctx.now()?;
        let mut safe = String::new();
        let mut dash = false;
        for c in name.to_lowercase().chars() {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                safe.push(c);
                dash = false
            } else if !dash {
                safe.push('-');
                dash = true
            }
        }
        let safe = safe.trim_matches('-').chars().take(120).collect::<String>();
        let safe = if safe.is_empty() { "image" } else { &safe };
        let relative = format!("chat-attachments/{batch}/{id}-{safe}.b64");
        let kind = if mime.starts_with("image/") && !mime.contains("svg") {
            "image"
        } else {
            "document"
        };
        let row = json!({"id":id,"batchId":batch,"runId":null,"fileName":name,"mimeType":mime,"sizeBytes":bytes.len(),"assetRelativePath":format!(".creator/{relative}"),"kind":kind,"createdAt":now,"consumedAt":null});
        disk::write(
            &root,
            &relative,
            format!("{}\n", STANDARD.encode(&bytes)).as_bytes(),
        )?;
        rows.push(row.clone());
        doc["updatedAt"] = json!(now);
        disk::write_json(&root, INDEX, &doc)?;
        Ok(UploadSummary {
            id,
            batch_id: batch.to_owned(),
            file_name: name,
            mime_type: mime,
            size_bytes: bytes.len(),
            kind,
        })
    })
}
// Stored run rows can predate the current upload response. Keep missing values null.
const SUMMARY: [&str; 6] = ["id", "batchId", "fileName", "mimeType", "sizeBytes", "kind"];
fn summary(row: &Value) -> Value {
    let mut v = json!({});
    for key in SUMMARY {
        v[key] = row[key].clone()
    }
    v
}
fn check_restored(ctx: &Context, wid: &str, creator: &Path, rows: &[Value]) -> Result<()> {
    let root = creator.parent().ok_or_else(|| invalid("Missing workspace root."))?;
    codevalanche_projects::registry::check_restored_attachments(&ctx.projects, root, wid, rows, || {
        queue_references(creator)
    })
}
pub fn read(ctx: &Context, wid: &str, id: &str, dest: Option<&str>) -> Result<Asset> {
    let root = ctx.creator_root(wid, "workspace.read")?;
    {
        let doc = index(ctx, wid, &root)?;
        let row = doc["attachments"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["id"] == id)
            .ok_or_else(|| {
                Error::new(
                    404,
                    "attachment_not_found",
                    format!("Chat attachment {id} was not found."),
                )
            })?;
        check_restored(ctx, wid, &root, std::slice::from_ref(row))?;
        let bytes = row_bytes(&root, row)?;
        Ok(Asset {
            headers: response_headers(
                text(row, "fileName"),
                text(row, "mimeType"),
                bytes.len(),
                "private, max-age=3600",
                dest,
            ),
            bytes,
        })
    }
}
fn row_bytes(root: &Path, row: &Value) -> Result<Vec<u8>> {
    let relative = text(row, "assetRelativePath")
        .strip_prefix(".creator/")
        .ok_or_else(|| invalid("Attachment asset path is invalid."))?;
    let path = disk::path(root, relative, false)?;
    let meta = fs::metadata(&path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            Error::new(
                404,
                "attachment_not_found",
                "Chat attachment asset is missing.",
            )
        } else {
            e.into()
        }
    })?;
    if !meta.is_file() || meta.len() > ((MAX_BYTES.div_ceil(3) * 4) + 2) as u64 {
        return Err(invalid(
            "Attachment asset exceeds the model request payload safety limit.",
        ));
    }
    let bytes = decode(&fs::read_to_string(disk::path(root, relative, false)?)?)?;
    integrity(text(row, "fileName"), text(row, "mimeType"), &bytes)?;
    Ok(bytes)
}
pub fn collect_expired(ctx: &Context, wid: &str) -> Result<Value> {
    let root = ctx.creator_root(wid, "workspace.edit")?;
    if !disk::path(&root, "chat-attachments", false)?.exists() {
        return Ok(json!({"deletedCount":0}));
    }
    disk::with_ledger_lock(&root, INDEX, || collect_inner(ctx, wid, &root))
}
pub(crate) fn queue_references(root: &Path) -> Option<BTreeSet<String>> {
    let unsent = codevalanche_projects::studio::ui::unsent_files(root)?;
    let directory = disk::path(root, "prompt-queues", false).ok()?;
    fn listing(path: &Path) -> Option<Vec<String>> {
        let mut names = Vec::new();
        match fs::read_dir(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(names),
            Err(_) => return None,
            Ok(entries) => {
                for e in entries {
                    let e = e.ok()?;
                    let name = e.file_name().into_string().ok()?;
                    if !name.ends_with(".json") {
                        continue;
                    }
                    if !e.file_type().ok()?.is_file() {
                        return None;
                    }
                    names.push(name)
                }
            }
        }
        names.sort();
        Some(names)
    }
    for _ in 0..3 {
        let before = listing(&directory)?;
        let mut ids: BTreeSet<String> = unsent.iter().cloned().collect();
        let mut changed = false;
        for name in &before {
            let path = disk::path(root, &format!("prompt-queues/{name}"), false).ok()?;
            let bytes = match fs::read(path) {
                Ok(b) => b,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    changed = true;
                    break;
                }
                Err(_) => return None,
            };
            let doc: Value = serde_json::from_slice(&bytes).ok()?;
            for row in doc["rows"].as_array()? {
                for attachment in row["payload"]["attachments"].as_array()? {
                    let id = &attachment["id"];
                    if id.is_null() {
                        continue;
                    }
                    let id = id.as_str()?;
                    if !id.is_empty() {
                        ids.insert(id.to_owned());
                    }
                }
            }
        }
        if !changed && listing(&directory)? == before {
            return Some(ids);
        }
    }
    None
}
fn collect_inner(ctx: &Context, wid: &str, root: &Path) -> Result<Value> {
    let mut doc = index(ctx, wid, root)?;
    let now = chrono::DateTime::parse_from_rfc3339(&ctx.now()?)
        .map_err(|_| invalid("Invalid attachment expiry timestamp."))?;
    let cutoff = now.timestamp_millis() - 86_400_000;
    let candidate = |v: &Value| {
        v["consumedAt"].is_null()
            && v.get("acceptedSnapshotHold").is_none()
            && chrono::DateTime::parse_from_rfc3339(text(v, "createdAt"))
                .is_ok_and(|d| d.timestamp_millis() < cutoff)
    };
    if !doc["attachments"].as_array().unwrap().iter().any(candidate) {
        remove_empty_batches(root, now.timestamp_millis());
        return Ok(json!({"deletedCount":0}));
    }
    let Some(refs) = queue_references(root) else {
        remove_empty_batches(root, now.timestamp_millis());
        return Ok(json!({"deletedCount":0}));
    };
    let mut removed = BTreeSet::new();
    for row in doc["attachments"].as_array().unwrap() {
        if candidate(row) && !refs.contains(text(row, "id")) {
            let relative = text(row, "assetRelativePath")
                .strip_prefix(".creator/")
                .ok_or_else(|| invalid("Attachment asset path is invalid."))?;
            let path = disk::path(root, relative, true)?;
            match fs::remove_file(path) {
                Ok(()) => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.into()),
            }
            removed.insert(text(row, "id").to_owned());
        }
    }
    if !removed.is_empty() {
        doc["attachments"]
            .as_array_mut()
            .unwrap()
            .retain(|r| !removed.contains(text(r, "id")));
        doc["updatedAt"] = json!(ctx.now()?);
        disk::write_json(root, INDEX, &doc)?;
    }
    remove_empty_batches(root, now.timestamp_millis());
    Ok(json!({"deletedCount":removed.len()}))
}
fn remove_empty_batches(root: &Path, now: i64) {
    let Ok(directory) = disk::path(root, "chat-attachments", false) else {
        return;
    };
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(String::from) else {
            continue;
        };
        if !name.starts_with("cab_")
            || name.len() < 5
            || name.len() > 96
            || !name[4..]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            continue;
        }
        let Ok(path) = disk::path(root, &format!("chat-attachments/{name}"), false) else {
            continue;
        };
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_dir() || meta.file_type().is_symlink() {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64);
        if modified.is_none_or(|t| t > now - 60_000) {
            continue;
        }
        if fs::read_dir(&path)
            .ok()
            .is_some_and(|mut entries| entries.next().is_none())
        {
            let _ = fs::remove_dir(path);
        }
    }
}
pub fn response_headers(
    name: &str,
    mime: &str,
    length: usize,
    cache: &str,
    dest: Option<&str>,
) -> BTreeMap<String, String> {
    let essence = mime.split(';').next().unwrap_or("").trim().to_lowercase();
    let dest = dest.unwrap_or("").trim().to_lowercase();
    let disposition = if ["image/svg+xml", "application/svg+xml"].contains(&essence.as_str())
        && !["image", "iframe"].contains(&dest.as_str())
    {
        "attachment"
    } else {
        "inline"
    };
    let mut encoded = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            encoded.push(b as char)
        } else {
            encoded.push_str(&format!("%{b:02X}"))
        }
    }
    [("Cache-Control",cache.to_owned()),("Content-Security-Policy","default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'".into()),("Content-Disposition",format!("{disposition}; filename*=UTF-8''{encoded}")),("Content-Length",length.to_string()),("Content-Type",mime.to_owned()),("X-Content-Type-Options","nosniff".into())].into_iter().map(|(k,v)|(k.into(),v)).collect()
}
