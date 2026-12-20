use crate::catalog::CatalogEntry;
use crate::registry;
use crate::store::{list_store_runtime_entries,read_store_receipt_entry};
use serde_json::{json,Value};
use std::path::Path;

pub(crate) const MAX_ARTIFACT_SIZE_BYTES: u64 = 1 << 40;
const DISCOVERY_ID_PREFIX: &str = "hf-";

/// Parse and validate the `artifact` object of a discovery pull (LM Studio
/// parity: installing any Hugging Face GGUF, not only baked catalog entries).
///
/// Every clause is a refusal with a typed message BEFORE a socket opens:
///   - the id is namespaced (`hf-` prefix), a safe path segment, and may only
///     reuse a directory whose receipt carries the SAME tag (an id that maps
///     to someone else's bytes would let a publish clobber them);
///   - the tag is a valid record tag and must not shadow a catalog tag or a
///     registry installation;
///   - the URL is pinned to `https://huggingface.co/` literally — scheme and
///     host are not parsed out of attacker-controlled text, they are prefix
///     facts;
///   - sha256/sizeBytes follow the no-digest-free-download law;
///   - `architectureRunnable` arrives as the TypeScript gate's verdict
///     (computed against the bundled build's architecture allowlist) and an
///     absent verdict refuses — nothing is guessed here.
///
/// Returns the synthesized entry plus the receipt extras that record
/// provenance (source, url, revision, license, capability flags).
pub fn parse_pull_artifact(
    catalog: &[CatalogEntry],
    model_store_root: &Path,
    tag: &str,
    body: &Value,
) -> Result<Option<(CatalogEntry, Value)>, (u16, String)> {
    let Some(artifact) = body.get("artifact").and_then(Value::as_object) else {
        return Ok(None);
    };
    let field = |key: &str| -> Result<String, (u16, String)> {
        artifact
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .ok_or_else(|| (400, format!("artifact_{key}_missing")))
    };

    let id = field("id")?;
    if !id.starts_with(DISCOVERY_ID_PREFIX)
        || id.len() > 128
        || !registry::is_safe_file_name(&id)
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err((400, "artifact_id_invalid".to_string()));
    }
    if catalog.iter().any(|entry| entry.id == id) {
        return Err((409, "artifact_id_reserved_by_catalog".to_string()));
    }

    if !registry::is_valid_record_tag(tag) {
        return Err((400, "artifact_tag_invalid".to_string()));
    }
    if registry::registry_list(model_store_root)
        .iter()
        .any(|record| record.tag.eq_ignore_ascii_case(tag))
    {
        return Err((409, "artifact_tag_reserved_by_registry".to_string()));
    }
    // Another receipt directory already answering to this tag must be the SAME
    // directory this pull would publish into — otherwise two ids share a name.
    if let Some(existing) = list_store_runtime_entries(model_store_root)
        .into_iter()
        .find(|entry| entry.tag.eq_ignore_ascii_case(tag))
    {
        if existing.id != id {
            return Err((409, "artifact_tag_reserved_by_store".to_string()));
        }
    }
    // And the target directory, when it exists, must already belong to this
    // tag — a valid receipt for a DIFFERENT tag refuses; unreadable leftovers
    // are replaced (the transfer lane clears the directory on publish).
    let target_dir = model_store_root.join(&id);
    if target_dir.exists() {
        if let Some(existing) = read_store_receipt_entry(&target_dir) {
            if existing.tag != tag {
                return Err((409, "artifact_id_reserved_by_store".to_string()));
            }
        }
    }

    let file = field("file")?;
    if !registry::is_safe_file_name(&file) || !file.to_ascii_lowercase().ends_with(".gguf") {
        return Err((400, "artifact_file_invalid".to_string()));
    }

    let sha256 = field("sha256")?.to_ascii_lowercase();
    if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err((400, "artifact_sha256_invalid".to_string()));
    }

    let size_bytes = artifact
        .get("sizeBytes")
        .and_then(Value::as_u64)
        .filter(|value| (1..=MAX_ARTIFACT_SIZE_BYTES).contains(value))
        .ok_or_else(|| (400, "artifact_size_invalid".to_string()))?;

    let url = field("url")?;
    if !url.starts_with("https://huggingface.co/") {
        return Err((400, "artifact_url_untrusted".to_string()));
    }
    let extra_parts = parse_extra_parts(artifact.get("parts"), &file, size_bytes)?;

    let label = field("label")?;
    if label.len() > 200 {
        return Err((400, "artifact_label_invalid".to_string()));
    }

    let quant = field("quant")?;
    if quant.len() > 32
        || !quant
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err((400, "artifact_quant_invalid".to_string()));
    }

    let repo = field("repo")?;
    if repo.len() > 160 {
        return Err((400, "artifact_repo_invalid".to_string()));
    }

    let architecture_runnable = artifact
        .get("architectureRunnable")
        .and_then(Value::as_bool)
        .ok_or_else(|| (400, "artifact_architecture_verdict_missing".to_string()))?;

    let mut extras = serde_json::Map::new();
    extras.insert("source".to_string(), json!("discovery"));
    extras.insert("sourceUrl".to_string(), json!(url));
    if let Some(revision) = artifact.get("revision").and_then(Value::as_str) {
        let revision = revision.trim();
        if !revision.is_empty() && revision.len() <= 64 && revision.bytes().all(|b| b.is_ascii_alphanumeric()) {
            extras.insert("sourceRevision".to_string(), json!(revision));
        }
    }
    if let Some(license) = artifact.get("license").and_then(Value::as_str) {
        let license = license.trim();
        if !license.is_empty() && license.len() <= 64 {
            extras.insert("license".to_string(), json!(license));
        }
    }
    if let Some(emits) = artifact.get("emitsReasoningChannel").and_then(Value::as_bool) {
        extras.insert("emitsReasoningChannel".to_string(), json!(emits));
    }

    let entry = CatalogEntry {
        id,
        tag: tag.to_string(),
        label,
        repo,
        file,
        quant,
        size_bytes,
        sha256,
        download_url: url,
        architecture_runnable,
        // The registry convention: never trusted from the body.
        model_id: format!("creator-local:{tag}"),
        chat_template: None,
        extra_parts,
    };
    Ok(Some((entry, Value::Object(extras))))
}

/// Bug 11: the further parts of a split GGUF set, published beside `file`.
/// Absent or empty is a single-file artifact. Every part is a safe file name
/// of its own, from the same trusted origin, with its own digest and size.
fn parse_extra_parts(
    parts: Option<&Value>,
    file: &str,
    first_size: u64,
) -> Result<Vec<crate::catalog::ArtifactPart>, (u16, String)> {
    let Some(parts) = parts.filter(|parts| !parts.is_null()) else {
        return Ok(Vec::new());
    };
    let invalid = || (400, "artifact_parts_invalid".to_string());
    let parts = parts.as_array().filter(|parts| parts.len() <= 63).ok_or_else(invalid)?;
    let mut total = first_size;
    let mut seen = vec![file.to_ascii_lowercase()];
    let mut out = Vec::with_capacity(parts.len());
    for part in parts {
        let text = |key: &str| part.get(key).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty());
        let part_file = text("file").ok_or_else(invalid)?;
        if !registry::is_safe_file_name(part_file)
            || !part_file.to_ascii_lowercase().ends_with(".gguf")
            || seen.contains(&part_file.to_ascii_lowercase())
        {
            return Err(invalid());
        }
        seen.push(part_file.to_ascii_lowercase());
        let sha256 = text("sha256").ok_or_else(invalid)?.to_ascii_lowercase();
        if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(invalid());
        }
        let url = text("url").filter(|url| url.starts_with("https://huggingface.co/")).ok_or_else(invalid)?;
        let size_bytes = part.get("sizeBytes").and_then(Value::as_u64).filter(|n| *n > 0).ok_or_else(invalid)?;
        total = total.checked_add(size_bytes).filter(|n| *n <= MAX_ARTIFACT_SIZE_BYTES).ok_or_else(invalid)?;
        out.push(crate::catalog::ArtifactPart {
            file: part_file.to_string(),
            size_bytes,
            sha256,
            download_url: url.to_string(),
        });
    }
    Ok(out)
}
