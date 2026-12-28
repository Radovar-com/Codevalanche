//! The installation registry — WO-LOCAL-RUNTIME-BUS F1, write side.
//!
//! Rust is the WRITER of installation records; TypeScript READS them through
//! `lib/desktop/codevalancheDesktopModelPackageV2.ts`. Every field name, format
//! string and validation rule here mirrors that module VERBATIM — a drift in
//! either direction makes an installed model invisible to the product, so the
//! reader's strictness is reproduced, not approximated:
//!
//!   - a record that cannot vouch for its digest, size and artifact location
//!     is refused on read (None, never a partial record);
//!   - writes are atomic (temp file + `fs::rename`) so a reader observes
//!     nothing or a complete record;
//!   - adoption of pre-registry per-catalog-id directories records
//!     `artifact.kind: "legacy-dir"` and NEVER moves bytes;
//!   - imports content-address their bytes under `blobs/sha256/<digest>/`
//!     after a streamed whole-file hash — the digest in the record is the
//!     digest of what is actually on disk, computed here, never claimed.
//!
//! The GGUF header parse is bounded everywhere (string lengths, kv count,
//! total header read) because an import source is UNTRUSTED bytes: a header
//! field the caps cannot reach degrades to null metadata (the TS contract's
//! "null when unreadable"), while a header that lies about lengths beyond the
//! caps is a typed refusal.

#[path = "registry_gguf_metadata.rs"]
mod gguf_metadata;
#[path = "registry_import_space.rs"]
mod import_space;

use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

use codevalanche_fs_atomic::atomic;
use codevalanche_sha256::{to_hex, Sha256};
use serde_json::{json, Map, Value};

// INSTALLATION_FORMAT, LEGACY_INSTALLATION_FORMAT, INSTALLATIONS_DIR, BLOBS_DIR, BLOBS_ALGO_DIR,
// STAGING_DIR.
// LEGACY_INSTALLATION_FORMAT is the SAME document written by the pre-rename product
// (AUDIT-SCHEMA-DRIFT U5): accepted on READ, never written (`to_json` emits the
// canonical spelling). The staging tree belongs to the transfer lane; adoption never scans it.
include!("registry_names.rs");

const MAX_GGUF_STRING_BYTES: u64 = 512 * 1024;
const MAX_GGUF_HEADER_READ_BYTES: u64 = 16 * 1024 * 1024;
const MAX_GGUF_HEADER_SKIP_BYTES: u64 = 512 * 1024 * 1024;
const IO_CHUNK_BYTES: usize = 64 * 1024;
/// Max safe JS integer — the TS reader refuses sizes `Number.isSafeInteger`
/// cannot represent, so the writer never mints one.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

// ----------------------------------------------------------------- contract

/// One artifact location, mirroring `CodevalancheModelInstallationArtifact`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallationArtifact {
    /// Bytes live in the content-addressed blob store.
    Blob { digest: String, file_name: String },
    /// Bytes live in a pre-registry per-catalog-id directory, untouched.
    LegacyDir { directory_name: String, file_name: String },
}

/// Mirrors `CodevalancheModelInstallationProvenance`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallationProvenance {
    /// "catalog-seed" | "user-import-file" | "user-import-url".
    pub source: String,
    pub repo: Option<String>,
    pub commit: Option<String>,
    pub url: Option<String>,
    pub imported_at: String,
}

/// Mirrors `CodevalancheModelInstallationRecord`. `format`, `artifactFormat`,
/// `operations` and `modalities` are constants of the v1 contract (the TS
/// reader forces them), so they are spelled at the serialization boundary
/// rather than stored per record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallationRecord {
    pub installation_id: String,
    pub tag: String,
    pub model_id: String,
    pub label: String,
    pub artifact: InstallationArtifact,
    pub size_bytes: u64,
    pub sha256: String,
    pub architecture: Option<String>,
    pub gpu_layer_count: Option<u64>,
    pub context_window_tokens: Option<u64>,
    pub emits_reasoning_channel: bool,
    pub provenance: InstallationProvenance,
}

/// The route-facing typed refusal, same shape as `RuntimeRefusal`.
#[derive(Debug)]
pub struct RegistryRefusal {
    pub http_status: u16,
    pub code: &'static str,
    pub message: String,
}

fn refusal(http_status: u16, code: &'static str, message: String) -> RegistryRefusal {
    RegistryRefusal { http_status, code, message }
}

impl InstallationRecord {
    /// The exact wire/disk shape `readCodevalancheModelInstallationRecord` accepts.
    pub fn to_json(&self) -> Value {
        let artifact = match &self.artifact {
            InstallationArtifact::Blob { digest, file_name } => json!({
                "kind": "blob",
                "digest": digest,
                "fileName": file_name,
            }),
            InstallationArtifact::LegacyDir { directory_name, file_name } => json!({
                "kind": "legacy-dir",
                "directoryName": directory_name,
                "fileName": file_name,
            }),
        };
        let mut provenance = Map::new();
        provenance.insert("source".to_string(), Value::String(self.provenance.source.clone()));
        if let Some(repo) = &self.provenance.repo {
            provenance.insert("repo".to_string(), Value::String(repo.clone()));
        }
        if let Some(commit) = &self.provenance.commit {
            provenance.insert("commit".to_string(), Value::String(commit.clone()));
        }
        if let Some(url) = &self.provenance.url {
            provenance.insert("url".to_string(), Value::String(url.clone()));
        }
        provenance.insert(
            "importedAt".to_string(),
            Value::String(self.provenance.imported_at.clone()),
        );
        json!({
            "format": INSTALLATION_FORMAT,
            "installationId": self.installation_id,
            "tag": self.tag,
            "modelId": self.model_id,
            "label": self.label,
            "artifactFormat": "gguf",
            "artifact": artifact,
            "sizeBytes": self.size_bytes,
            "sha256": self.sha256,
            "architecture": self.architecture,
            "gpuLayerCount": self.gpu_layer_count,
            "contextWindowTokens": self.context_window_tokens,
            "operations": ["chat"],
            "modalities": ["text"],
            "emitsReasoningChannel": self.emits_reasoning_channel,
            "provenance": Value::Object(provenance),
        })
    }

    /// Where this record's bytes live under the store root.
    pub fn artifact_path(&self, store_root: &Path) -> PathBuf {
        match &self.artifact {
            InstallationArtifact::Blob { digest, file_name } => store_root
                .join(BLOBS_DIR)
                .join(BLOBS_ALGO_DIR)
                .join(digest)
                .join(file_name),
            InstallationArtifact::LegacyDir { directory_name, file_name } => {
                store_root.join(directory_name).join(file_name)
            }
        }
    }
}

// ------------------------------------------------------------ strict reader

/// Strict reader, mirroring `readCodevalancheModelInstallationRecord` clause for
/// clause: missing or malformed REQUIRED keys return None, unknown extra keys
/// are tolerated, and the nullable metadata fields coerce to None rather than
/// refusing (exactly the TS `readNullable*` behavior).
pub fn record_from_json(value: &Value) -> Option<InstallationRecord> {
    let record = value.as_object()?;
    // U5: exactly two accepted spellings of ONE format — the canonical name and
    // the pre-rename name. Not a prefix or version-range rule: an unknown
    // format still refuses, because a document nobody validated is not a record.
    match record.get("format").and_then(Value::as_str) {
        Some(INSTALLATION_FORMAT) | Some(LEGACY_INSTALLATION_FORMAT) => {}
        _ => return None,
    }
    let installation_id = non_empty_trimmed(record.get("installationId"))?;
    let tag = non_empty_trimmed(record.get("tag"))?;
    let model_id = non_empty_trimmed(record.get("modelId"))?;
    let label = non_empty_trimmed(record.get("label"))?;
    let sha256 = non_empty_trimmed(record.get("sha256"))?;
    let provenance_raw = record.get("provenance")?.as_object()?;
    let imported_at = non_empty_trimmed(provenance_raw.get("importedAt"))?;
    if !is_valid_record_tag(&tag) {
        return None;
    }
    if model_id != format!("creator-local:{tag}") {
        return None;
    }
    if !is_lower_hex_64(&sha256) {
        return None;
    }
    if record.get("artifactFormat").and_then(Value::as_str) != Some("gguf") {
        return None;
    }
    let size_bytes = record.get("sizeBytes").and_then(Value::as_u64)?;
    if size_bytes == 0 || size_bytes > MAX_SAFE_INTEGER {
        return None;
    }

    let artifact_raw = record.get("artifact")?.as_object()?;
    let artifact = match artifact_raw.get("kind").and_then(Value::as_str) {
        Some("blob") => {
            let digest = non_empty_trimmed(artifact_raw.get("digest"))?;
            let file_name = safe_file_name(artifact_raw.get("fileName"))?;
            if !is_lower_hex_64(&digest) {
                return None;
            }
            InstallationArtifact::Blob { digest, file_name }
        }
        Some("legacy-dir") => {
            let directory_name = safe_file_name(artifact_raw.get("directoryName"))?;
            let file_name = safe_file_name(artifact_raw.get("fileName"))?;
            InstallationArtifact::LegacyDir { directory_name, file_name }
        }
        _ => return None,
    };

    let source = provenance_raw.get("source").and_then(Value::as_str)?;
    if !matches!(source, "catalog-seed" | "user-import-file" | "user-import-url") {
        return None;
    }

    Some(InstallationRecord {
        installation_id,
        tag,
        model_id,
        label,
        artifact,
        size_bytes,
        sha256,
        architecture: non_empty_trimmed(record.get("architecture")),
        gpu_layer_count: nullable_positive_integer(record.get("gpuLayerCount")),
        context_window_tokens: nullable_positive_integer(record.get("contextWindowTokens")),
        emits_reasoning_channel: record.get("emitsReasoningChannel") == Some(&Value::Bool(true)),
        provenance: InstallationProvenance {
            source: source.to_string(),
            repo: non_empty_trimmed(provenance_raw.get("repo")),
            commit: non_empty_trimmed(provenance_raw.get("commit")),
            url: non_empty_trimmed(provenance_raw.get("url")),
            imported_at,
        },
    })
}

/// Strict file reader: any parse or validation failure is None — the caller
/// treats it as "not installed", never as a crash.
pub fn read_record(path: &Path) -> Option<InstallationRecord> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    record_from_json(&parsed)
}

/// Atomic write through the canonical `atomic::replace_file` (temp sibling, fsync, rename)
/// onto the final name — a reader sees nothing or the whole record.
pub fn write_record(store_root: &Path, record: &InstallationRecord) -> Result<(), RegistryRefusal> {
    let _writer = lock_registry_writer(store_root)?;
    write_record_locked(store_root, record)
}

fn write_record_locked(store_root: &Path, record: &InstallationRecord) -> Result<(), RegistryRefusal> {
    if !is_safe_file_name(&record.installation_id) {
        return Err(refusal(
            500,
            "registry_id_invalid",
            format!("installation id is not a safe file name: {}", record.installation_id),
        ));
    }
    let dir = store_root.join(INSTALLATIONS_DIR);
    fs::create_dir_all(&dir).map_err(|error| {
        refusal(500, "registry_storage_failed", format!("creating installations dir: {error}"))
    })?;
    let final_path = dir.join(format!("{}.json", record.installation_id));
    let payload = format!("{:#}\n", record.to_json());
    atomic::replace_file(&final_path, payload.as_bytes()).map_err(|error| {
        refusal(500, "registry_storage_failed", format!("publishing record: {error}"))
    })
}

// -------------------------------------------------------------------- list

/// Every VALID record in `installations/*.json`, regardless of whether its
/// bytes are present — the reference-counting and duplicate-tag questions must
/// see records whose artifacts are momentarily unreadable.
fn read_all_records(store_root: &Path) -> Vec<InstallationRecord> {
    let Ok(entries) = fs::read_dir(store_root.join(INSTALLATIONS_DIR)) else {
        return Vec::new();
    };
    let mut records: Vec<InstallationRecord> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("json"))
        .filter_map(|path| read_record(&path))
        .collect();
    records.sort_by(|left, right| left.tag.cmp(&right.tag));
    records
}

/// The listing surface: valid records whose artifact exists at its recorded size. A record
/// without bytes is not an installation — honesty over optimism — but the
/// check is fs metadata only, never a hash.
pub fn registry_list(store_root: &Path) -> Vec<InstallationRecord> {
    let mut records = read_all_records(store_root);
    records.retain(|record| {
        fs::metadata(record.artifact_path(store_root))
            .map(|metadata| metadata.is_file() && metadata.len() == record.size_bytes)
            .unwrap_or(false)
    });
    records
}

// ------------------------------------------------------------------- adopt

pub struct AdoptOutcome {
    pub adopted: Vec<String>,
    pub skipped: Vec<String>,
}

/// One pre-registry receipt, validated with EXACTLY `read_store_entry`'s
/// semantics (main.rs): every metadata field present with its type, and the
/// directory holding EXACTLY the receipt plus the artifact it names.
struct LegacyReceipt {
    tag: String,
    label: String,
    repo: String,
    file: String,
    size_bytes: u64,
    downloaded_at: String,
    sha256: String,
}

fn read_legacy_receipt(model_dir: &Path) -> Option<LegacyReceipt> {
    let raw = fs::read_to_string(model_dir.join("model.json")).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let record = parsed.as_object()?;

    // Discovery installs (LM Studio parity) are first-class store receipts the
    // runtime doors already start; adopting them as registry records would
    // give one artifact two identities. Legacy receipts predate the `source`
    // field, so its very presence marks a non-legacy receipt.
    if record.get("source").is_some() {
        return None;
    }

    let tag = non_empty_trimmed(record.get("tag"))?;
    non_empty_trimmed(record.get("modelId"))?;
    let label = non_empty_trimmed(record.get("label"))?;
    let repo = non_empty_trimmed(record.get("repo"))?;
    let file = non_empty_trimmed(record.get("file"))?;
    non_empty_trimmed(record.get("quant"))?;
    let size_bytes = record.get("sizeBytes")?.as_u64()?;
    let downloaded_at = non_empty_trimmed(record.get("downloadedAt"))?;
    let sha256 = record.get("sha256")?.as_str()?.to_string();

    let mut names: Vec<String> = fs::read_dir(model_dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    let mut expected = vec!["model.json".to_string(), file.clone()];
    expected.sort();
    expected.dedup();
    if names != expected {
        return None;
    }

    Some(LegacyReceipt { tag, label, repo, file, size_bytes, downloaded_at, sha256 })
}

/// Adopt every valid legacy install into the registry as `legacy-dir` records
/// — bytes NEVER move. A tag that already has a record is listed under
/// `skipped`, as is a receipt whose fields cannot mint a record the strict
/// reader would accept (writing a record my own reader refuses would be an
/// installation in name only).
pub fn registry_adopt(store_root: &Path) -> AdoptOutcome {
    let mut adopted: Vec<String> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    let mut existing_tags: Vec<String> =
        read_all_records(store_root).into_iter().map(|record| record.tag).collect();

    let Ok(entries) = fs::read_dir(store_root) else {
        return AdoptOutcome { adopted, skipped };
    };
    let mut model_dirs: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .filter(|path| {
            let name = path.file_name().map(|name| name.to_string_lossy().to_string());
            !matches!(
                name.as_deref(),
                Some(INSTALLATIONS_DIR) | Some(BLOBS_DIR) | Some(STAGING_DIR)
            )
        })
        .collect();
    model_dirs.sort();

    for model_dir in model_dirs {
        let Some(receipt) = read_legacy_receipt(&model_dir) else {
            continue; // Not a valid legacy install; nothing to adopt or report.
        };
        if existing_tags.iter().any(|tag| tag == &receipt.tag) {
            skipped.push(receipt.tag);
            continue;
        }
        let directory_name = model_dir
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        let sha256 = receipt.sha256.trim().to_ascii_lowercase();
        let record_viable = is_valid_record_tag(&receipt.tag)
            && is_lower_hex_64(&sha256)
            && receipt.size_bytes > 0
            && receipt.size_bytes <= MAX_SAFE_INTEGER
            && is_safe_file_name(&directory_name)
            && is_safe_file_name(&receipt.file);
        if !record_viable {
            skipped.push(receipt.tag);
            continue;
        }
        let installation_id = match new_installation_id() {
            Ok(id) => id,
            Err(_) => {
                skipped.push(receipt.tag);
                continue;
            }
        };
        let record = InstallationRecord {
            installation_id,
            tag: receipt.tag.clone(),
            model_id: format!("creator-local:{}", receipt.tag),
            label: receipt.label,
            artifact: InstallationArtifact::LegacyDir {
                directory_name,
                file_name: receipt.file,
            },
            size_bytes: receipt.size_bytes,
            sha256,
            architecture: None,
            gpu_layer_count: None,
            context_window_tokens: None,
            // Today's strip semantics adopted as DATA (the F3 flag): deepseek-r1
            // thinks out loud; everything else adopted from the catalog does not.
            emits_reasoning_channel: receipt.tag.to_ascii_lowercase().contains("deepseek-r1"),
            provenance: InstallationProvenance {
                source: "catalog-seed".to_string(),
                repo: Some(receipt.repo),
                commit: None,
                url: None,
                imported_at: receipt.downloaded_at,
            },
        };
        match write_record(store_root, &record) {
            Ok(()) => {
                existing_tags.push(record.tag.clone());
                adopted.push(record.tag);
            }
            Err(_) => skipped.push(record.tag),
        }
    }
    adopted.sort();
    skipped.sort();
    AdoptOutcome { adopted, skipped }
}

// ------------------------------------------------------------------- import

/// Import a GGUF file the user already has: streamed whole-file hash, bounded
/// header parse, an independent content-addressed copy, then one atomic record
/// write. Codevalanche-owned bytes never share an inode with the user's source.
pub fn registry_import_file(
    store_root: &Path,
    source_path: &Path,
    label: Option<&str>,
    tag: Option<&str>,
) -> Result<InstallationRecord, RegistryRefusal> {
    let metadata = fs::metadata(source_path).map_err(|error| {
        refusal(
            400,
            "registry_source_missing",
            format!("source file unreadable: {}: {error}", source_path.display()),
        )
    })?;
    if !metadata.is_file() {
        return Err(refusal(
            400,
            "registry_source_missing",
            format!("source is not a file: {}", source_path.display()),
        ));
    }
    if metadata.len() == 0 {
        return Err(refusal(
            400,
            "registry_source_empty",
            format!("source file is empty: {}", source_path.display()),
        ));
    }

    let file_name = source_path
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string)
        .ok_or_else(|| {
            refusal(
                400,
                "registry_file_name_invalid",
                format!("source file name is not representable: {}", source_path.display()),
            )
        })?;
    if !is_safe_file_name(&file_name) {
        return Err(refusal(
            400,
            "registry_file_name_invalid",
            format!(
                "source file name must be a plain segment (no separators, no leading dot): {file_name}"
            ),
        ));
    }

    if crate::catalog::is_vision_adapter_file(&file_name) {
        return Err(refusal(400, "codevalanche_local_model_incompatible",
            "A vision adapter is not a standalone model. Choose a complete GGUF model.".into()));
    }
    if crate::catalog::split_gguf_part(&file_name).is_some() {
        return Err(split_import_refusal());
    }
    let header = parse_gguf_header(source_path, true)?;

    let (digest, size_bytes) = hash_file_streamed(source_path).map_err(|error| {
        refusal(400, "registry_source_missing", format!("hashing source file: {error}"))
    })?;
    if size_bytes == 0 || size_bytes > MAX_SAFE_INTEGER {
        return Err(refusal(
            400,
            "registry_source_empty",
            format!("source file size {size_bytes} is outside the recordable range"),
        ));
    }

    let tag = match tag {
        Some(raw) => {
            let candidate = raw.trim().to_string();
            if !is_valid_import_tag(&candidate) {
                return Err(refusal(
                    400,
                    "registry_tag_invalid",
                    format!(
                        "tag must match ^[a-z0-9][a-z0-9._-]{{0,63}}$ (case-insensitive): {candidate}"
                    ),
                ));
            }
            candidate
        }
        None => format!("import-{}", &digest[..8]),
    };
    let _writer = lock_registry_writer(store_root)?;
    refuse_tag_collision(store_root, &tag)?;

    place_blob(store_root, source_path, &digest, &file_name)?;

    let label = label
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| default_label(&file_name, &tag));

    let record = InstallationRecord {
        installation_id: new_installation_id()?,
        tag: tag.clone(),
        model_id: format!("creator-local:{tag}"),
        label,
        artifact: InstallationArtifact::Blob { digest: digest.clone(), file_name },
        size_bytes,
        sha256: digest,
        architecture: header.architecture,
        gpu_layer_count: header.block_count.map(|blocks| blocks.saturating_add(1)),
        context_window_tokens: header.context_length,
        // Unknown imports default false: a wrong false shows reasoning text, a
        // wrong true eats user bytes — the visible failure is the safer one.
        emits_reasoning_channel: false,
        provenance: InstallationProvenance {
            source: "user-import-file".to_string(),
            repo: None,
            commit: None,
            url: None,
            imported_at: iso_now(),
        },
    };
    write_record_locked(store_root, &record)?;
    Ok(record)
}

/// A tag must be free in BOTH worlds: the registry and the pre-registry
/// receipts (the /api/tags merge would otherwise show one name for two
/// different byte sets). Receipt tags are read loosely on purpose — even a
/// half-valid receipt reserves its name.
fn refuse_tag_collision(store_root: &Path, tag: &str) -> Result<(), RegistryRefusal> {
    if read_all_records(store_root)
        .iter()
        .any(|record| record.tag.eq_ignore_ascii_case(tag))
    {
        return Err(refusal(
            409,
            "registry_tag_exists",
            format!("an installation record already uses the tag {tag}"),
        ));
    }
    if let Ok(entries) = fs::read_dir(store_root) {
        for entry in entries.filter_map(|entry| entry.ok()) {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name = path.file_name().map(|name| name.to_string_lossy().to_string());
            if matches!(
                name.as_deref(),
                Some(INSTALLATIONS_DIR) | Some(BLOBS_DIR) | Some(STAGING_DIR)
            ) {
                continue;
            }
            let receipt_tag = fs::read_to_string(path.join("model.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .and_then(|value| {
                    value.get("tag").and_then(Value::as_str).map(|tag| tag.trim().to_string())
                });
            if let Some(receipt_tag) = receipt_tag {
                if receipt_tag.eq_ignore_ascii_case(tag) {
                    return Err(refusal(
                        409,
                        "registry_tag_exists",
                        format!("a pre-registry install already uses the tag {tag}"),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Content-addressed placement. Existing and staged targets are hashed before
/// acceptance; a path and file length alone never establish identity. The
/// copy stages to a temp sibling and renames, so a torn copy never sits at the
/// final path.
fn place_blob(
    store_root: &Path,
    source_path: &Path,
    digest: &str,
    file_name: &str,
) -> Result<(), RegistryRefusal> {
    let blob_dir = store_root.join(BLOBS_DIR).join(BLOBS_ALGO_DIR).join(digest);
    fs::create_dir_all(&blob_dir).map_err(|error| {
        refusal(500, "registry_storage_failed", format!("creating blob dir: {error}"))
    })?;
    let target = blob_dir.join(file_name);
    if fs::metadata(&target)
        .map(|metadata| metadata.is_file())
        .unwrap_or(false)
    {
        let (observed, _) = hash_file_streamed(&target).map_err(|error| {
            refusal(
                500,
                "registry_storage_failed",
                format!("hashing existing blob: {error}"),
            )
        })?;
        if observed == digest {
            return Ok(());
        }
        return Err(refusal(
            409,
            "registry_blob_digest_mismatch",
            format!("existing blob digest {observed} does not match its address {digest}"),
        ));
    }
    let temp = blob_dir.join(format!(".importing-{file_name}"));
    import_space::copy_that_fits(source_path, &blob_dir, &temp)?;
    let (observed, _) = hash_file_streamed(&temp).map_err(|error| {
        let _ = fs::remove_file(&temp);
        refusal(
            500,
            "registry_storage_failed",
            format!("hashing staged blob: {error}"),
        )
    })?;
    if observed != digest {
        let _ = fs::remove_file(&temp);
        return Err(refusal(
            409,
            "registry_source_changed",
            format!("staged blob digest {observed} does not match imported source {digest}"),
        ));
    }
    atomic::move_entry(&temp, &target).map_err(|error| {
        let _ = fs::remove_file(&temp);
        refusal(500, "registry_storage_failed", format!("publishing blob: {error}"))
    })
}

fn default_label(file_name: &str, tag: &str) -> String {
    let stem = file_name
        .strip_suffix(".gguf")
        .or_else(|| file_name.strip_suffix(".GGUF"))
        .unwrap_or(file_name)
        .trim();
    if stem.is_empty() {
        tag.to_string()
    } else {
        stem.to_string()
    }
}

// ------------------------------------------------------------------- remove

fn lease_refusal(error: std::io::Error) -> RegistryRefusal {
    match error.kind() {
        std::io::ErrorKind::WouldBlock => refusal(409, "registry_model_busy", error.to_string()),
        std::io::ErrorKind::InvalidInput => refusal(400, "registry_id_invalid", error.to_string()),
        _ => refusal(500, "registry_storage_failed", format!("locking model files: {error}")),
    }
}
fn lock_registry_writer(store_root: &Path) -> Result<codevalanche_engine_control::artifact_lease::LockLease, RegistryRefusal> {
    codevalanche_engine_control::artifact_lease::lock_registry_writer(store_root).map_err(lease_refusal)
}
/// Shared protocol, now reused by immutable launch-facts producers.
pub fn lock_model_artifact(store_root: &Path, artifact: &Path, shared: bool) -> Result<codevalanche_engine_control::artifact_lease::LockLease, RegistryRefusal> {
    codevalanche_engine_control::artifact_lease::lock_model_artifact(store_root, artifact, shared).map_err(lease_refusal)
}

/// Delete one record. Blob bytes are garbage-collected only when the LAST
/// record referencing the digest goes; legacy directories are NEVER touched —
/// the pre-registry delete flow owns them.
pub fn registry_remove(
    store_root: &Path,
    installation_id: &str,
) -> Result<InstallationRecord, RegistryRefusal> {
    let installation_id = installation_id.trim();
    if !is_safe_file_name(installation_id) {
        return Err(refusal(
            400,
            "registry_id_invalid",
            format!("installation id is not a safe file name: {installation_id}"),
        ));
    }
    let _writer = lock_registry_writer(store_root)?;
    let record_path = store_root.join(INSTALLATIONS_DIR).join(format!("{installation_id}.json"));
    let Some(record) = read_record(&record_path) else {
        return Err(refusal(
            404,
            "registry_record_not_found",
            format!("no valid installation record with id {installation_id}"),
        ));
    };
    let artifact_path = record.artifact_path(store_root);
    let _unused = lock_model_artifact(store_root, &artifact_path, false)?;
    if let InstallationArtifact::Blob { digest, .. } = &record.artifact {
        let still_referenced = read_all_records(store_root).iter().any(|other| {
            other.installation_id != record.installation_id && matches!(&other.artifact, InstallationArtifact::Blob { digest: other_digest, .. }
                if other_digest == digest)
        });
        if !still_referenced {
            let blob_dir = store_root.join(BLOBS_DIR).join(BLOBS_ALGO_DIR).join(digest);
            remove_last_blob(&record_path, &artifact_path, &blob_dir)?;
            return Ok(record);
        }
    }
    fs::remove_file(&record_path).map_err(|error| {
        refusal(500, "registry_storage_failed", format!("removing record file: {error}"))
    })?;
    Ok(record)
}

/// Keep the owned GGUF intact until both directory cleanup and record removal
/// succeed. Moving within this store is constant-time even for a large model.
/// On an ordinary filesystem failure the exact record and GGUF are restored;
/// recursive cleanup can never partially destroy the only model copy.
fn remove_last_blob(record_path: &Path, artifact_path: &Path, blob_dir: &Path) -> Result<(), RegistryRefusal> {
    let suffix = new_installation_id()?;
    let backup_record = record_path.with_extension(format!("remove-{suffix}-record"));
    let backup_artifact = record_path.with_extension(format!("remove-{suffix}-artifact"));
    atomic::copy_file_atomic(record_path, &backup_record).map_err(|error| refusal(500, "registry_storage_failed", format!("preserving installation record: {error}")))?;
    let moved = match atomic::move_entry(artifact_path, &backup_artifact) {
        Ok(()) => true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
        Err(error) => {
            let _ = fs::remove_file(&backup_record);
            return Err(refusal(500, "registry_storage_failed", format!("preserving model bytes before removal: {error}")));
        }
    };
    let remove = (|| -> std::io::Result<()> {
        match fs::remove_dir_all(blob_dir) {
            Ok(()) => {},
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
            Err(error) => return Err(error),
        }
        fs::remove_file(record_path)?;
        if moved { fs::remove_file(&backup_artifact)?; }
        Ok(())
    })();
    if let Err(error) = remove {
        let restore = (|| -> std::io::Result<()> {
            if moved {
                fs::create_dir_all(blob_dir)?;
                atomic::move_entry(&backup_artifact, artifact_path)?;
            }
            if !record_path.exists() { atomic::move_entry(&backup_record, record_path)?; }
            Ok(())
        })();
        if let Err(restore_error) = restore {
            return Err(refusal(500, "registry_remove_recovery_required", format!("removal failed: {error}; restoration failed: {restore_error}; preserved files: {}, {}", backup_record.display(), backup_artifact.display())));
        }
        let _ = fs::remove_file(&backup_record);
        return Err(refusal(500, "registry_storage_failed", format!("removal failed; installation restored: {error}")));
    }
    // Only a small duplicate metadata file can remain after successful commit.
    let _ = fs::remove_file(&backup_record);
    Ok(())
}

// ---------------------------------------------------------------- gguf read

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GgufHeader {
    pub architecture: Option<String>,
    pub block_count: Option<u64>,
    pub context_length: Option<u64>,
    /// The three further figures llama.cpp itself uses to size a KV cache
    /// (LAI-05). Read from the same bounded pass, so knowing what a context
    /// window COSTS needs no second read of the artifact.
    pub embedding_length: Option<u64>,
    pub head_count: Option<u64>,
    pub head_count_kv: Option<u64>,
    /// `<arch>.attention.head_count_kv` when the header states ONE PER LAYER.
    ///
    /// Measured 2026-09-05 on the installed `gemma-4-26B_q4_0-it.gguf`: this key
    /// is a 30-element array there, `[8,8,8,8,8,2, …]`. The parser skipped every
    /// array, so the architecture whose cache is hardest to size was the one
    /// left with no KV figure at all, and `kv_bytes_per_token` fell back to the
    /// full head count — a 16x over-estimate that priced a 262,144-token window
    /// at 88 GB.
    pub head_count_kv_per_layer: Vec<u64>,
    /// `<arch>.attention.key_length` / `.value_length`. Authoritative when
    /// present: Gemma 4 states 512 where `embedding_length / head_count` would
    /// answer 176, and Qwen3.8 states 256 where it would answer 213.
    pub key_length: Option<u64>,
    pub value_length: Option<u64>,
    /// The same two for the SLIDING-WINDOW layers, which Gemma 4 sizes at half.
    pub key_length_swa: Option<u64>,
    pub value_length_swa: Option<u64>,
    /// `<arch>.attention.sliding_window` and `.sliding_window_pattern`: how many
    /// tokens a sliding layer sees, and which layers slide. A sliding layer's
    /// cache is capped at the window, so it costs a constant rather than growing
    /// with the conversation.
    pub sliding_window: Option<u64>,
    pub sliding_window_pattern: Vec<bool>,
    /// `<arch>.expert_count` / `.expert_used_count`. Recorded for the receipt;
    /// every expert is resident whatever the routing does.
    pub expert_count: Option<u64>,
    pub expert_used_count: Option<u64>,
}

fn split_import_refusal() -> RegistryRefusal {
    refusal(400, "codevalanche_local_model_incompatible",
        "This file is part of a split model. Choose a single-file GGUF model.".into())
}

/// Bounded GGUF header parse. Refusals are reserved for "this is not a GGUF
/// file" (magic, version) and for headers that LIE beyond the caps (string
/// lengths over 64KB, arithmetic that overflows); a merely truncated or
/// unknown-typed header degrades to null metadata, mirroring the TS
/// contract's "null when unreadable".
pub fn read_gguf_header(path: &Path) -> Result<GgufHeader, RegistryRefusal> {
    parse_gguf_header(path, false)
}

fn parse_gguf_header(path: &Path, standalone_import: bool) -> Result<GgufHeader, RegistryRefusal> {
    let file = File::open(path).map_err(|error| {
        refusal(
            400,
            "registry_source_missing",
            format!("source file unreadable: {}: {error}", path.display()),
        )
    })?;
    let mut reader = HeaderReader { inner: BufReader::new(file), consumed: 0, skipped: 0 };

    let mut magic = [0u8; 4];
    reader.read_exact(&mut magic).map_err(|_| {
        refusal(
            400,
            "registry_source_not_gguf",
            "file is too small to carry a GGUF header".to_string(),
        )
    })?;
    if magic != *b"GGUF" {
        return Err(refusal(
            400,
            "registry_source_not_gguf",
            format!(
                "file magic is not GGUF: first 4 bytes are {:02x} {:02x} {:02x} {:02x}",
                magic[0], magic[1], magic[2], magic[3]
            ),
        ));
    }
    let version = reader.read_u32().map_err(|_| truncated_header_refusal())?;
    if version != 2 && version != 3 {
        return Err(refusal(
            400,
            "registry_gguf_version_unsupported",
            format!("GGUF version {version} is not supported (accepted: 2, 3)"),
        ));
    }
    let _tensor_count = reader.read_u64().map_err(|_| truncated_header_refusal())?;
    let kv_count = reader.read_u64().map_err(|_| truncated_header_refusal())?;

    gguf_metadata::read(reader, kv_count, standalone_import)
}

/// The largest array this parser will materialise. Every array it reads is a
/// per-LAYER figure, and no shipped model has more layers than this; anything
/// longer is a header this reader declines rather than a model it can size.
const MAX_GGUF_ARRAY_ELEMENTS: u64 = 4_096;

/// Read one array of fixed-width scalars into memory, bounded.
///
/// `Ok(Some(values))` = read. `Ok(None)` = truncated, an element type without a
/// computed width, or longer than the cap: the caller stops parsing and keeps
/// what it already extracted, exactly as `skip_array` does. `Err` = the header
/// lies beyond the caps. Booleans arrive as 0/1, which is how
/// `sliding_window_pattern` is stored.
fn read_int_array(reader: &mut HeaderReader) -> Result<Option<Vec<u64>>, RegistryRefusal> {
    let Ok(element_type) = reader.read_u32() else { return Ok(None) };
    let Ok(count) = reader.read_u64() else { return Ok(None) };
    let Some(size) = gguf_fixed_value_size(element_type) else { return Ok(None) };
    if count > MAX_GGUF_ARRAY_ELEMENTS {
        let Some(total) = count.checked_mul(size) else {
            return Err(refusal(
                400,
                "registry_gguf_header_invalid",
                format!("GGUF array size overflows: {count} elements of {size} bytes"),
            ));
        };
        // Too long to be a per-layer figure, but still a well-formed array:
        // skip it and keep parsing rather than abandoning the whole header.
        if reader.skip(total).is_err() {
            return Ok(None);
        }
        return Ok(Some(Vec::new()));
    }
    let mut values = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let Ok(bytes) = reader.read_bytes(size as usize) else { return Ok(None) };
        // Type 7 is `bool`, which `gguf_int_value` deliberately does not answer
        // for a scalar. `sliding_window_pattern` is an array of them, so it is
        // read as 0/1 here and turned back into flags by the caller.
        let value = if element_type == 7 {
            u64::from(bytes[0] != 0)
        } else {
            let Some(value) = gguf_int_value(element_type, &bytes) else { return Ok(None) };
            value
        };
        values.push(value);
    }
    Ok(Some(values))
}

fn truncated_header_refusal() -> RegistryRefusal {
    refusal(
        400,
        "registry_source_not_gguf",
        "file ends inside the fixed GGUF header".to_string(),
    )
}

fn oversized_string_refusal(length: u64) -> RegistryRefusal {
    refusal(
        400,
        "registry_gguf_header_invalid",
        format!("GGUF header declares a {length}-byte string; the 512KB cap refuses it"),
    )
}

/// Skip one array value by computed size. Ok(true) = skipped (or budget hit —
/// the caller's budget check stops the loop), Ok(false) = truncated or
/// unknown element type (stop parsing, keep what was extracted), Err = the
/// header lies beyond the caps.
fn skip_array(reader: &mut HeaderReader) -> Result<bool, RegistryRefusal> {
    let Ok(element_type) = reader.read_u32() else { return Ok(false) };
    let Ok(count) = reader.read_u64() else { return Ok(false) };
    if element_type == 8 {
        for _ in 0..count {
            if reader.consumed >= MAX_GGUF_HEADER_READ_BYTES {
                return Ok(true);
            }
            let Ok(text_len) = reader.read_u64() else { return Ok(false) };
            if text_len > MAX_GGUF_STRING_BYTES {
                return Err(oversized_string_refusal(text_len));
            }
            if reader.skip(text_len).is_err() {
                return Ok(false);
            }
        }
        return Ok(true);
    }
    // Nested arrays have no computed size; stop parsing rather than guess.
    if element_type == 9 {
        return Ok(false);
    }
    let Some(size) = gguf_fixed_value_size(element_type) else { return Ok(false) };
    let Some(total) = count.checked_mul(size) else {
        return Err(refusal(
            400,
            "registry_gguf_header_invalid",
            format!("GGUF array size overflows: {count} elements of {size} bytes"),
        ));
    };
    if reader.skip(total).is_err() {
        return Ok(false);
    }
    Ok(true)
}

/// Fixed-size GGUF value widths. 0..=7 are the v1 scalar set; 10..=12 are the
/// 64-bit scalars GGUF v2+ files actually carry — a parser without them
/// desyncs on every real artifact.
fn gguf_fixed_value_size(value_type: u32) -> Option<u64> {
    match value_type {
        0 | 1 | 7 => Some(1),        // uint8, int8, bool
        2 | 3 => Some(2),            // uint16, int16
        4..=6 => Some(4),        // uint32, int32, float32
        10..=12 => Some(8),     // uint64, int64, float64
        _ => None,
    }
}

/// "Any int type": the unsigned and non-negative signed scalar encodings.
fn gguf_int_value(value_type: u32, bytes: &[u8]) -> Option<u64> {
    match (value_type, bytes.len()) {
        (0, 1) => Some(u64::from(bytes[0])),
        (1, 1) => i8::from_le_bytes([bytes[0]]).try_into().ok(),
        (2, 2) => Some(u64::from(u16::from_le_bytes([bytes[0], bytes[1]]))),
        (3, 2) => i16::from_le_bytes([bytes[0], bytes[1]]).try_into().ok(),
        (4, 4) => bytes.try_into().ok().map(|raw: [u8; 4]| u64::from(u32::from_le_bytes(raw))),
        (5, 4) => bytes
            .try_into()
            .ok()
            .and_then(|raw: [u8; 4]| u64::try_from(i32::from_le_bytes(raw)).ok()),
        (10, 8) => bytes.try_into().ok().map(u64::from_le_bytes),
        (11, 8) => bytes
            .try_into()
            .ok()
            .and_then(|raw: [u8; 8]| u64::try_from(i64::from_le_bytes(raw)).ok()),
        _ => None,
    }
}

/// A budget-counting reader over the header. `consumed` tracks bytes actually
/// read into userspace (bounded by `MAX_GGUF_HEADER_READ_BYTES`); `skipped`
/// tracks O(1) seek distances past large tokenizer arrays/strings separately
/// (bounded by `MAX_GGUF_HEADER_SKIP_BYTES`) so large `tokenizer.ggml.tokens`
/// or `scores`/`merges` arrays never starve later `block_count`/`context_length`
/// metadata keys.
struct HeaderReader {
    inner: BufReader<File>,
    consumed: u64,
    skipped: u64,
}

impl HeaderReader {
    fn read_exact(&mut self, buffer: &mut [u8]) -> std::io::Result<()> {
        self.inner.read_exact(buffer)?;
        self.consumed = self.consumed.saturating_add(buffer.len() as u64);
        Ok(())
    }

    fn read_bytes(&mut self, length: usize) -> std::io::Result<Vec<u8>> {
        let mut buffer = vec![0u8; length];
        self.read_exact(&mut buffer)?;
        Ok(buffer)
    }

    fn read_u32(&mut self) -> std::io::Result<u32> {
        let mut raw = [0u8; 4];
        self.read_exact(&mut raw)?;
        Ok(u32::from_le_bytes(raw))
    }

    fn read_u64(&mut self) -> std::io::Result<u64> {
        let mut raw = [0u8; 8];
        self.read_exact(&mut raw)?;
        Ok(u64::from_le_bytes(raw))
    }

    fn skip(&mut self, length: u64) -> std::io::Result<()> {
        let next_skipped = self.skipped.saturating_add(length);
        if next_skipped > MAX_GGUF_HEADER_SKIP_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "skip budget exceeded",
            ));
        }
        let offset = i64::try_from(length).map_err(|_| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "skip length overflows")
        })?;
        // Seek past the end is legal; the NEXT read fails, which the kv loop
        // treats as a graceful stop.
        self.inner.seek_relative(offset)?;
        self.skipped = next_skipped;
        Ok(())
    }
}

// ----------------------------------------------------------------- helpers

fn hash_file_streamed(path: &Path) -> std::io::Result<(String, u64)> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut chunk = vec![0u8; IO_CHUNK_BYTES];
    let mut total = 0u64;
    loop {
        let read = file.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        hasher.update(&chunk[..read]);
        total += read as u64;
    }
    Ok((to_hex(&hasher.finalize()), total))
}

fn new_installation_id() -> Result<String, RegistryRefusal> {
    let token = crate::random_token().map_err(|error| {
        refusal(500, "registry_storage_failed", format!("installation id entropy: {error}"))
    })?;
    Ok(format!("inst-{}", &token[..32]))
}

fn iso_now() -> String {
    crate::iso8601_utc_ms(crate::now_ms().unwrap_or(0))
}

fn non_empty_trimmed(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?.trim();
    if text.is_empty() {
        return None;
    }
    Some(text.to_string())
}

fn nullable_positive_integer(value: Option<&Value>) -> Option<u64> {
    let number = value?.as_u64()?;
    if number == 0 || number > MAX_SAFE_INTEGER {
        return None;
    }
    Some(number)
}

fn safe_file_name(value: Option<&Value>) -> Option<String> {
    let text = non_empty_trimmed(value)?;
    if is_safe_file_name(&text) {
        Some(text)
    } else {
        None
    }
}

/// Mirrors the TS `readSafeFileName`: a path SEGMENT, not a path.
pub(crate) fn is_safe_file_name(text: &str) -> bool {
    if text.is_empty() || text == "." || text == ".." || text.starts_with('.') {
        return false;
    }
    !text
        .chars()
        .any(|ch| matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
}

fn is_lower_hex_64(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_valid_tag_segment(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// Mirrors the TS `INSTALLATION_TAG_PATTERN` (one optional `:variant`).
pub(crate) fn is_valid_record_tag(tag: &str) -> bool {
    match tag.split_once(':') {
        Some((name, variant)) => is_valid_tag_segment(name) && is_valid_tag_segment(variant),
        None => is_valid_tag_segment(tag),
    }
}

/// Import tags are stricter: no colon — the variant convention belongs to the
/// catalog, and a user-chosen tag stays one segment.
fn is_valid_import_tag(tag: &str) -> bool {
    is_valid_tag_segment(tag)
}

// -------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_sha256::sha256_hex;

    fn temp_store(label: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "cec-registry-{label}-{}-{}",
            std::process::id(),
            crate::now_ms().unwrap()
        ));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn blob_record(id: &str, tag: &str, digest: &str) -> InstallationRecord {
        InstallationRecord {
            installation_id: id.to_string(),
            tag: tag.to_string(),
            model_id: format!("creator-local:{tag}"),
            label: "Test Model".to_string(),
            artifact: InstallationArtifact::Blob {
                digest: digest.to_string(),
                file_name: "model.gguf".to_string(),
            },
            size_bytes: 1234,
            sha256: digest.to_string(),
            architecture: Some("qwen2".to_string()),
            gpu_layer_count: Some(25),
            context_window_tokens: Some(32768),
            emits_reasoning_channel: false,
            provenance: InstallationProvenance {
                source: "user-import-file".to_string(),
                repo: None,
                commit: None,
                url: None,
                imported_at: "2026-08-14T00:00:00.000Z".to_string(),
            },
        }
    }

    fn write_legacy_dir(
        store: &Path,
        dir_name: &str,
        tag: &str,
        file: &str,
        sha256: &str,
    ) -> PathBuf {
        let model_dir = store.join(dir_name);
        fs::create_dir_all(&model_dir).unwrap();
        let receipt = json!({
            "tag": tag,
            "modelId": format!("creator-local:{tag}"),
            "label": "Legacy Model",
            "repo": "example/legacy",
            "file": file,
            "quant": "Q4_K_M",
            "sizeBytes": b"legacy-bytes".len() as u64,
            "downloadedAt": "2026-08-01T10:00:00.000Z",
            "sha256": sha256,
        });
        fs::write(model_dir.join("model.json"), receipt.to_string()).unwrap();
        fs::write(model_dir.join(file), b"legacy-bytes").unwrap();
        model_dir
    }

    fn synthetic_gguf() -> Vec<u8> {
        fn push_string(bytes: &mut Vec<u8>, text: &str) {
            bytes.extend_from_slice(&(text.len() as u64).to_le_bytes());
            bytes.extend_from_slice(text.as_bytes());
        }
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"GGUF");
        bytes.extend_from_slice(&3u32.to_le_bytes());
        bytes.extend_from_slice(&0u64.to_le_bytes()); // tensor_count
        bytes.extend_from_slice(&3u64.to_le_bytes()); // metadata_kv_count
        push_string(&mut bytes, "general.architecture");
        bytes.extend_from_slice(&8u32.to_le_bytes()); // string
        push_string(&mut bytes, "qwen2");
        push_string(&mut bytes, "qwen2.block_count");
        bytes.extend_from_slice(&4u32.to_le_bytes()); // uint32
        bytes.extend_from_slice(&24u32.to_le_bytes());
        push_string(&mut bytes, "qwen2.context_length");
        bytes.extend_from_slice(&4u32.to_le_bytes()); // uint32
        bytes.extend_from_slice(&32768u32.to_le_bytes());
        bytes
    }

    /// U5 (AUDIT-SCHEMA-DRIFT): a receipt written by the pre-rename product
    /// spells its format `creator-model-installation/v1`. Refusing it made the
    /// whole legacy generation of installs invisible at once. It is accepted
    /// with EVERY other field validated exactly as the canonical spelling, and
    /// what this process writes back is always the canonical format.
    #[test]
    fn a_legacy_creator_receipt_is_accepted_and_returns_the_canonical_format() {
        let digest = "a".repeat(64);
        let record = blob_record("inst-legacy", "legacy-tag", &digest);
        let canonical = record.to_json();
        let with_format = |format: Value| {
            let mut copy = canonical.as_object().unwrap().clone();
            copy.insert("format".to_string(), format);
            Value::Object(copy)
        };

        let legacy = with_format(json!(LEGACY_INSTALLATION_FORMAT));
        let parsed = record_from_json(&legacy).expect("the legacy receipt format is accepted");
        assert_eq!(parsed, record, "every other field parses exactly as the canonical spelling");
        assert_eq!(
            parsed.to_json().get("format").and_then(Value::as_str),
            Some(INSTALLATION_FORMAT),
            "the canonical format is what this process writes back",
        );

        // Acceptance is exactly two spellings, not a relaxed prefix rule.
        assert!(record_from_json(&with_format(json!("creator-model-installation/v2"))).is_none());
        assert!(record_from_json(&with_format(json!("model-installation/v1"))).is_none());
        assert!(record_from_json(&with_format(json!("other/v1"))).is_none());

        // Legacy spelling does NOT relax any other clause.
        let mut broken = legacy.as_object().unwrap().clone();
        broken.insert("sizeBytes".to_string(), json!(0));
        assert!(record_from_json(&Value::Object(broken)).is_none());
        let mut broken = legacy.as_object().unwrap().clone();
        broken.insert("modelId".to_string(), json!("creator-local:other"));
        assert!(record_from_json(&Value::Object(broken)).is_none());
        let mut broken = legacy.as_object().unwrap().clone();
        broken.insert("artifactFormat".to_string(), json!("safetensors"));
        assert!(record_from_json(&Value::Object(broken)).is_none());
    }

    #[test]
    fn record_roundtrip_survives_and_malformed_records_refuse() {
        let store = temp_store("roundtrip");
        let digest = "a".repeat(64);
        let mut record = blob_record("inst-roundtrip", "import-aaaaaaaa", &digest);
        record.provenance.repo = Some("example/repo".to_string());
        record.emits_reasoning_channel = true;
        write_record(&store, &record).unwrap();

        let path = store.join(INSTALLATIONS_DIR).join("inst-roundtrip.json");
        let read_back = read_record(&path).expect("written record reads back");
        assert_eq!(read_back, record);

        // The serialized form carries the contract constants verbatim.
        let raw: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw.get("format").unwrap(), INSTALLATION_FORMAT);
        assert_eq!(raw.get("artifactFormat").unwrap(), "gguf");
        assert_eq!(raw.get("operations").unwrap(), &json!(["chat"]));
        assert_eq!(raw.get("modalities").unwrap(), &json!(["text"]));

        // Each REQUIRED clause refuses alone; the reader never yields partials.
        let base = record.to_json();
        let mutate = |key: &str, value: Value| {
            let mut broken = base.as_object().unwrap().clone();
            broken.insert(key.to_string(), value);
            Value::Object(broken)
        };
        assert!(record_from_json(&mutate("format", json!("other/v1"))).is_none());
        assert!(record_from_json(&mutate("sizeBytes", json!(0))).is_none());
        assert!(record_from_json(&mutate("modelId", json!("creator-local:other"))).is_none());
        assert!(record_from_json(&mutate("sha256", json!("A".repeat(64)))).is_none());
        assert!(record_from_json(&mutate("artifact", json!({ "kind": "blob" }))).is_none());
        assert!(record_from_json(&mutate(
            "artifact",
            json!({ "kind": "blob", "digest": "a".repeat(64), "fileName": "../evil.gguf" })
        ))
        .is_none());
        assert!(record_from_json(&mutate("provenance", json!({ "source": "catalog-seed" })))
            .is_none());
        assert!(record_from_json(&mutate(
            "provenance",
            json!({ "source": "elsewhere", "importedAt": "2026-08-14T00:00:00.000Z" })
        ))
        .is_none());
        // Nullable metadata coerces instead of refusing, exactly like the TS reader.
        let coerced = record_from_json(&mutate("gpuLayerCount", json!(-3))).unwrap();
        assert_eq!(coerced.gpu_layer_count, None);

        fs::remove_dir_all(&store).unwrap();
    }

    #[test]
    fn adoption_records_legacy_installs_once_and_skips_reruns() {
        let store = temp_store("adopt");
        let sha = "b".repeat(64);
        write_legacy_dir(&store, "codevalanche-local-test", "test:1b", "test.gguf", &sha);
        write_legacy_dir(&store, "codevalanche-local-deepseek", "deepseek-r1:7b", "ds.gguf", &sha);
        // An invalid legacy dir (broken two-entry rule) is not an install at all.
        let broken = write_legacy_dir(&store, "codevalanche-local-broken", "broken:1b", "b.gguf", &sha);
        fs::write(broken.join("stray.bin"), b"x").unwrap();

        let first = registry_adopt(&store);
        assert_eq!(first.adopted, vec!["deepseek-r1:7b".to_string(), "test:1b".to_string()]);
        assert!(first.skipped.is_empty());

        let records = registry_list(&store);
        assert_eq!(records.len(), 2);
        let test = records.iter().find(|record| record.tag == "test:1b").unwrap();
        assert_eq!(test.model_id, "creator-local:test:1b");
        assert_eq!(
            test.artifact,
            InstallationArtifact::LegacyDir {
                directory_name: "codevalanche-local-test".to_string(),
                file_name: "test.gguf".to_string(),
            }
        );
        assert_eq!(test.provenance.source, "catalog-seed");
        assert_eq!(test.provenance.repo.as_deref(), Some("example/legacy"));
        assert_eq!(test.provenance.imported_at, "2026-08-01T10:00:00.000Z");
        assert!(!test.emits_reasoning_channel);
        let deepseek = records.iter().find(|record| record.tag == "deepseek-r1:7b").unwrap();
        assert!(deepseek.emits_reasoning_channel);

        let second = registry_adopt(&store);
        assert!(second.adopted.is_empty());
        assert_eq!(second.skipped, vec!["deepseek-r1:7b".to_string(), "test:1b".to_string()]);

        fs::remove_dir_all(&store).unwrap();
    }

    #[test]
    fn single_file_import_refuses_shards_and_projectors() {
        let store = temp_store("standalone");
        let inputs = temp_store("standalone-inputs");
        let with_count = |count: u16| {
            let mut bytes = synthetic_gguf();
            bytes[16..24].copy_from_slice(&4u64.to_le_bytes());
            bytes.extend_from_slice(&11u64.to_le_bytes());
            bytes.extend_from_slice(b"split.count");
            bytes.extend_from_slice(&2u32.to_le_bytes());
            bytes.extend_from_slice(&count.to_le_bytes());
            bytes
        };
        for (name, bytes) in [
            ("weights-00001-of-00003.gguf", synthetic_gguf()),
            ("weights-00003-of-00003.GGUF", synthetic_gguf()),
            ("mmproj-F16.gguf", synthetic_gguf()),
            ("renamed.gguf", with_count(3)),
        ] {
            let source = inputs.join(name);
            fs::write(&source, &bytes).unwrap();
            assert!(read_gguf_header(&source).is_ok());
            let error = registry_import_file(&store, &source, None, None).expect_err(name);
            assert_eq!(error.code, "codevalanche_local_model_incompatible");
            assert!(registry_list(&store).is_empty());
            assert!(!store.join(BLOBS_DIR).exists());
            assert_eq!(fs::read(&source).unwrap(), bytes);
        }
        let complete = inputs.join("mmproject.gguf");
        fs::write(&complete, with_count(1)).unwrap();
        registry_import_file(&store, &complete, None, None).expect("one complete file");
        assert_eq!(registry_list(&store).len(), 1);
        fs::remove_dir_all(store).unwrap();
        fs::remove_dir_all(inputs).unwrap();
    }

    #[test]
    fn import_places_bytes_and_mints_the_contract_record() {
        let store = temp_store("import");
        let source_dir = temp_store("import-src");
        let bytes = synthetic_gguf();
        let expected_digest = sha256_hex(&bytes);
        let source = source_dir.join("tiny-import.gguf");
        fs::write(&source, &bytes).unwrap();

        let record = registry_import_file(&store, &source, None, None).expect("import succeeds");
        assert_eq!(record.sha256, expected_digest);
        assert_eq!(record.tag, format!("import-{}", &expected_digest[..8]));
        assert_eq!(record.model_id, format!("creator-local:{}", record.tag));
        assert_eq!(record.architecture.as_deref(), Some("qwen2"));
        assert_eq!(record.gpu_layer_count, Some(25));
        assert_eq!(record.context_window_tokens, Some(32768));
        assert_eq!(record.size_bytes, bytes.len() as u64);
        assert_eq!(record.provenance.source, "user-import-file");
        assert!(!record.emits_reasoning_channel);
        assert_eq!(
            record.artifact,
            InstallationArtifact::Blob {
                digest: expected_digest.clone(),
                file_name: "tiny-import.gguf".to_string(),
            }
        );
        let blob_path = store
            .join(BLOBS_DIR)
            .join(BLOBS_ALGO_DIR)
            .join(&expected_digest)
            .join("tiny-import.gguf");
        assert_eq!(fs::read(&blob_path).unwrap(), bytes);
        assert_eq!(registry_list(&store).len(), 1);

        fs::remove_dir_all(&store).unwrap();
        fs::remove_dir_all(&source_dir).unwrap();
    }

    #[test]
    fn import_owns_an_independent_copy_of_user_bytes() {
        let store = temp_store("import-owned-copy");
        let source_dir = temp_store("import-owned-copy-src");
        let bytes = synthetic_gguf();
        let source = source_dir.join("owned.gguf");
        fs::write(&source, &bytes).unwrap();

        let record = registry_import_file(&store, &source, None, None).expect("import succeeds");
        let artifact = record.artifact_path(&store);
        let mut mutated = bytes.clone();
        mutated[4] ^= 0xff;
        fs::write(&source, &mutated).unwrap();

        assert_eq!(
            fs::read(&artifact).unwrap(),
            bytes,
            "mutating the user's source must not mutate Codevalanche-owned bytes"
        );

        fs::remove_dir_all(&store).unwrap();
        fs::remove_dir_all(&source_dir).unwrap();
    }

    #[test]
    fn import_refuses_a_same_size_corrupt_preexisting_blob() {
        let store = temp_store("import-corrupt-existing");
        let source_dir = temp_store("import-corrupt-existing-src");
        let bytes = synthetic_gguf();
        let digest = sha256_hex(&bytes);
        let source = source_dir.join("existing.gguf");
        fs::write(&source, &bytes).unwrap();

        let blob_dir = store.join(BLOBS_DIR).join(BLOBS_ALGO_DIR).join(&digest);
        fs::create_dir_all(&blob_dir).unwrap();
        let mut corrupt = bytes.clone();
        corrupt[4] ^= 0xff;
        fs::write(blob_dir.join("existing.gguf"), corrupt).unwrap();

        let error = registry_import_file(&store, &source, None, None)
            .expect_err("same-size corrupt target must not be trusted");
        assert_eq!(error.code, "registry_blob_digest_mismatch");
        assert!(
            registry_list(&store).is_empty(),
            "no record may bind corrupt bytes"
        );

        fs::remove_dir_all(&store).unwrap();
        fs::remove_dir_all(&source_dir).unwrap();
    }

    #[test]
    fn import_refuses_bad_magic_bad_names_and_taken_tags() {
        let store = temp_store("refuse");
        let source_dir = temp_store("refuse-src");

        // Non-GGUF magic names the actual first four bytes.
        let not_gguf = source_dir.join("fake.gguf");
        fs::write(&not_gguf, b"%PDF-1.7 not a model").unwrap();
        let error = registry_import_file(&store, &not_gguf, None, None).unwrap_err();
        assert_eq!(error.code, "registry_source_not_gguf");
        assert!(error.message.contains("25 50 44 46"), "message names the bytes: {}", error.message);

        // A leading-dot source name is refused before any bytes move.
        let hidden = source_dir.join(".sneaky.gguf");
        fs::write(&hidden, synthetic_gguf()).unwrap();
        let error = registry_import_file(&store, &hidden, None, None).unwrap_err();
        assert_eq!(error.code, "registry_file_name_invalid");
        // Separators can't exist in an on-disk segment; the validator refuses them directly.
        assert!(!is_safe_file_name("a/b.gguf"));
        assert!(!is_safe_file_name("a\\b.gguf"));

        // Missing and empty sources are typed refusals.
        let missing = registry_import_file(&store, &source_dir.join("absent.gguf"), None, None)
            .unwrap_err();
        assert_eq!(missing.code, "registry_source_missing");
        let empty_path = source_dir.join("empty.gguf");
        fs::write(&empty_path, b"").unwrap();
        let empty = registry_import_file(&store, &empty_path, None, None).unwrap_err();
        assert_eq!(empty.code, "registry_source_empty");

        // An invalid caller tag refuses before collision checks.
        let source = source_dir.join("tiny.gguf");
        fs::write(&source, synthetic_gguf()).unwrap();
        let bad_tag = registry_import_file(&store, &source, None, Some("-leading")).unwrap_err();
        assert_eq!(bad_tag.code, "registry_tag_invalid");

        // The same bytes import once; the default tag then collides.
        registry_import_file(&store, &source, None, None).expect("first import succeeds");
        let duplicate = registry_import_file(&store, &source, None, None).unwrap_err();
        assert_eq!(duplicate.code, "registry_tag_exists");

        // A legacy receipt's tag is reserved too.
        write_legacy_dir(&store, "codevalanche-local-held", "heldtag", "held.gguf", &"c".repeat(64));
        let held = registry_import_file(&store, &source, None, Some("heldtag")).unwrap_err();
        assert_eq!(held.code, "registry_tag_exists");

        fs::remove_dir_all(&store).unwrap();
        fs::remove_dir_all(&source_dir).unwrap();
    }

    #[test]
    fn remove_deletes_blobs_only_when_the_last_reference_goes() {
        #[cfg(unix)]
        if std::env::var_os("CODEVALANCHE_ASTRA121_REGISTRY_GC_ISOLATED").is_none() {
            // A concurrent test's fork inherits this process's flock handles
            // until exec. Give this lock sequence its own process so an
            // unrelated child cannot temporarily keep a completed writer busy.
            let name = "registry::tests::remove_deletes_blobs_only_when_the_last_reference_goes";
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", name, "--nocapture"])
                .env("CODEVALANCHE_ASTRA121_REGISTRY_GC_ISOLATED", "1")
                .output()
                .expect("start the exact registry reference-count fixture");
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(
                stdout.contains("running 1 test") && stdout.contains(name),
                "the child must run the original test, not an empty filter: {stdout}\n{stderr}"
            );
            assert!(output.status.success(), "{stdout}\n{stderr}");
            return;
        }

        let store = temp_store("remove");
        let source_dir = temp_store("remove-src");
        let bytes = synthetic_gguf();
        let digest = sha256_hex(&bytes);
        let source = source_dir.join("shared.gguf");
        fs::write(&source, &bytes).unwrap();

        let first = registry_import_file(&store, &source, None, None).expect("import succeeds");
        let mut second = blob_record("inst-second-ref", "second-ref", &digest);
        second.artifact = InstallationArtifact::Blob {
            digest: digest.clone(),
            file_name: "shared.gguf".to_string(),
        };
        second.sha256 = digest.clone();
        second.size_bytes = bytes.len() as u64;
        write_record(&store, &second).unwrap();

        let blob_dir = store.join(BLOBS_DIR).join(BLOBS_ALGO_DIR).join(&digest);
        assert!(blob_dir.join("shared.gguf").is_file());

        // Another record still references the digest: bytes stay.
        let removed = registry_remove(&store, &first.installation_id).expect("remove succeeds");
        assert_eq!(removed.tag, first.tag);
        assert!(blob_dir.join("shared.gguf").is_file(), "shared blob survives first remove");

        // Last reference gone: the blob directory goes with it.
        registry_remove(&store, "inst-second-ref").expect("second remove succeeds");
        assert!(!blob_dir.exists(), "blob dir deleted with last reference");

        // Removing again is a typed not-found, and legacy dirs are never touched.
        let missing = registry_remove(&store, "inst-second-ref").unwrap_err();
        assert_eq!(missing.code, "registry_record_not_found");
        let legacy_dir =
            write_legacy_dir(&store, "codevalanche-local-keep", "keep:1b", "keep.gguf", &"d".repeat(64));
        let outcome = registry_adopt(&store);
        assert_eq!(outcome.adopted, vec!["keep:1b".to_string()]);
        let record = registry_list(&store)
            .into_iter()
            .find(|record| record.tag == "keep:1b")
            .unwrap();
        registry_remove(&store, &record.installation_id).expect("legacy record removes");
        assert!(legacy_dir.join("keep.gguf").is_file(), "legacy bytes are never touched");
        assert!(legacy_dir.join("model.json").is_file(), "legacy receipt is never touched");

        let traversal = registry_remove(&store, "../engine.lock").unwrap_err();
        assert_eq!(traversal.code, "registry_id_invalid");

        fs::remove_dir_all(&store).unwrap();
        fs::remove_dir_all(&source_dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn remove_failure_preserves_the_installation_and_its_model_bytes() {
        use std::os::windows::fs::OpenOptionsExt;
        for locked_part in ["artifact", "record", "directory_cleanup"] {
            let store = temp_store(&format!("remove-failure-{locked_part}"));
            let source_dir = temp_store(&format!("remove-failure-source-{locked_part}"));
            let source = source_dir.join("preserved.gguf");
            let bytes = synthetic_gguf();
            fs::write(&source, &bytes).unwrap();
            let record = registry_import_file(&store, &source, None, None).unwrap();
            let record_path = store.join(INSTALLATIONS_DIR).join(format!("{}.json", record.installation_id));
            let artifact_path = record.artifact_path(&store);
            let cleanup_path = artifact_path.parent().unwrap().join("cleanup-blocked.tmp");
            fs::write(&cleanup_path, b"disposable cleanup obstruction").unwrap();
            let blocked_path = match locked_part {
                "artifact" => &artifact_path,
                "record" => &record_path,
                _ => &cleanup_path,
            };
            // A real Windows sharing violation, without ACL/user-data changes.
            let locked = fs::OpenOptions::new().read(true).share_mode(3).open(blocked_path).unwrap();
            assert!(registry_remove(&store, &record.installation_id).is_err());
            assert_eq!(registry_list(&store), vec![record.clone()], "failed {locked_part} removal must retain the visible installation");
            assert_eq!(fs::read(&artifact_path).unwrap(), bytes);
            drop(locked);
            registry_remove(&store, &record.installation_id).expect("removal can be retried after the obstruction ends");
            assert!(registry_list(&store).is_empty());
            fs::remove_dir_all(&store).unwrap();
            fs::remove_dir_all(&source_dir).unwrap();
        }
    }

    /// Set L10A_TINY_GGUF to Qwen/Qwen2.5-0.5B-Instruct-GGUF's qwen2.5-0.5b-instruct-q4_k_m.gguf.
    /// cargo test -p codevalanche-engine-control -- --ignored gguf_parser_reality_check
    #[test]
    #[ignore = "needs the real Qwen2.5 0.5B GGUF file named by L10A_TINY_GGUF"]
    fn gguf_parser_reality_check_reads_the_real_qwen_artifact() {
        let path = std::env::var_os("L10A_TINY_GGUF")
            .expect("this manual test requires L10A_TINY_GGUF");
        let header = read_gguf_header(Path::new(&path)).expect("real Qwen2.5 header parses");
        assert_eq!(header.architecture.as_deref(), Some("qwen2"));
        assert_eq!(header.block_count, Some(24));
        assert_eq!(header.context_length, Some(32_768));
    }

    #[test]
    fn read_gguf_header_reads_fields_past_large_string_and_20mb_skipped_array() {
        let dir = temp_store("gguf-large-header");
        let path = dir.join("large-header.gguf");
        let mut file = File::create(&path).unwrap();
        use std::io::Write;
        // GGUF v3 header with 4 KV pairs:
        // 1. general.architecture = "qwen4exp"
        // 2. tokenizer.chat_template = 128 KiB string (> 64 KiB old cap)
        // 3. tokenizer.ggml.scores = 5_242_880 float32s (20 MiB > 16 MiB old skip cap)
        // 4. qwen4exp.block_count = 40
        // 5. qwen4exp.context_length = 262144
        let write_str = |f: &mut File, s: &[u8]| {
            f.write_all(&(s.len() as u64).to_le_bytes()).unwrap();
            f.write_all(s).unwrap();
        };
        file.write_all(b"GGUF").unwrap();
        file.write_all(&3u32.to_le_bytes()).unwrap(); // version 3
        file.write_all(&0u64.to_le_bytes()).unwrap(); // tensor_count
        file.write_all(&5u64.to_le_bytes()).unwrap(); // kv_count

        // KV 1: general.architecture
        write_str(&mut file, b"general.architecture");
        file.write_all(&8u32.to_le_bytes()).unwrap();
        write_str(&mut file, b"qwen4exp");

        // KV 2: 128 KiB chat template string
        write_str(&mut file, b"tokenizer.chat_template");
        file.write_all(&8u32.to_le_bytes()).unwrap();
        let big_template = vec![b'x'; 128 * 1024];
        write_str(&mut file, &big_template);

        // KV 3: 20 MiB float32 array (type 9, elem type 6, count 5_242_880)
        write_str(&mut file, b"tokenizer.ggml.scores");
        file.write_all(&9u32.to_le_bytes()).unwrap();
        file.write_all(&6u32.to_le_bytes()).unwrap();
        let elem_count: u64 = 5 * 1024 * 1024;
        file.write_all(&elem_count.to_le_bytes()).unwrap();
        // Write 20 MiB of zeroes via seek + 1 byte or chunks
        let zero_chunk = vec![0u8; 1024 * 1024];
        for _ in 0..20 {
            file.write_all(&zero_chunk).unwrap();
        }

        // KV 4: qwen4exp.block_count = 40
        write_str(&mut file, b"qwen4exp.block_count");
        file.write_all(&4u32.to_le_bytes()).unwrap();
        file.write_all(&40u32.to_le_bytes()).unwrap();

        // KV 5: qwen4exp.context_length = 262144
        write_str(&mut file, b"qwen4exp.context_length");
        file.write_all(&4u32.to_le_bytes()).unwrap();
        file.write_all(&262_144u32.to_le_bytes()).unwrap();
        drop(file);

        let parsed = read_gguf_header(&path).expect("large GGUF header must parse");
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(parsed.architecture.as_deref(), Some("qwen4exp"));
        assert_eq!(parsed.block_count, Some(40));
        assert_eq!(parsed.context_length, Some(262_144));
    }
}
