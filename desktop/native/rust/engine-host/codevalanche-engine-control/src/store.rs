//! Existing receipt and registry projections shared by the resident and in-process owners.
use std::{collections::HashSet, fs, path::{Path, PathBuf}};
use serde_json::{json,Map,Value};
use serde::Serialize;
use crate::{catalog::CatalogEntry,registry};

#[derive(Serialize)]
pub struct TagRow {
    pub name: String,
    pub size: u64,
    pub modified_at: String,
    pub label: String,
}

fn validated_receipt(model_dir: &Path) -> Option<Value> {
    let receipt_path = model_dir.join("model.json");
    let raw = fs::read_to_string(&receipt_path).ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let record = parsed.as_object()?;

    non_empty_string(record, "tag")?;
    non_empty_string(record, "modelId")?;
    non_empty_string(record, "label")?;
    non_empty_string(record, "repo")?;
    let file = non_empty_string(record, "file")?;
    non_empty_string(record, "quant")?;
    record.get("sizeBytes")?.as_u64()?;
    non_empty_string(record, "downloadedAt")?;
    if !record.get("sha256")?.is_string() {
        return None;
    }

    let mut names: Vec<String> = fs::read_dir(model_dir)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    let mut expected = vec!["model.json".to_string(), file.clone()];
    // Bug 11: a split GGUF publishes its further parts beside the first.
    expected.extend(split_part_files(record));
    expected.sort();
    expected.dedup();
    if names != expected {
        return None;
    }
    Some(parsed)
}

pub fn read_store_entry(model_dir: &Path) -> Option<Value> {
    let parsed = validated_receipt(model_dir)?;
    let record = parsed.as_object()?;
    let tag = non_empty_string(record, "tag")?;
    let size_bytes = record.get("sizeBytes")?.as_u64()?;
    let downloaded_at = non_empty_string(record, "downloadedAt")?;
    // Additive fields beyond the {name,size,modified_at} minimum: the same
    // idiom the F1 registry projection uses — existing readers ignore them,
    // the Library surface reads them for honest per-model facts.
    let mut item = json!(TagRow {
        name: tag.to_owned(),
        size: record.get("totalSizeBytes").and_then(Value::as_u64).unwrap_or(size_bytes),
        modified_at: downloaded_at.to_owned(),
        label: record.get("label")?.as_str()?.to_owned(),
    });
    for key in ["quant", "repo", "file", "sha256"] {
        item[key] = record.get(key).cloned().unwrap_or(Value::Null);
    }
    for key in [
        "source",
        "sourceUrl",
        "sourceRevision",
        "license",
        "architecture",
        "contextWindowTokens",
        "gpuLayerCount",
        "emitsReasoningChannel",
    ] {
        if let Some(value) = record.get(key) {
            item[key] = value.clone();
        }
    }
    Some(item)
}

/// The further parts a receipt names (`splitParts[]`), each with a plain file name and size.
fn split_artifact_parts(record: &Map<String, Value>) -> Vec<crate::catalog::ArtifactPart> {
    record
        .get("splitParts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|part| {
            let file = part.get("file")?.as_str()?;
            if !registry::is_safe_file_name(file) {
                return None;
            }
            let size_bytes = part.get("sizeBytes")?.as_u64()?;
            let sha256 = part
                .get("sha256")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            Some(crate::catalog::ArtifactPart {
                file: file.to_string(),
                size_bytes,
                sha256,
                download_url: String::new(),
            })
        })
        .collect()
}

/// The further parts a receipt names (`splitParts[].file`), each a plain file name.
fn split_part_files(record: &Map<String, Value>) -> Vec<String> {
    record
        .get("splitParts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|part| part.get("file")?.as_str())
        .filter(|file| registry::is_safe_file_name(file))
        .map(str::to_string)
        .collect()
}

fn non_empty_string(record: &Map<String, Value>, key: &str) -> Option<String> {
    let value = record.get(key)?.as_str()?.trim();
    if value.is_empty() {
        return None;
    }
    Some(value.to_string())
}

/// A store receipt lifted to a startable entry (LM Studio parity, 20260829).
///
/// Discovery installs land as store receipts exactly like catalog pulls, so
/// startability is a property of the RECEIPT, not of catalog membership: the
/// same two-entry rule, the same field checks as `read_store_entry`, plus a
/// verified 64-hex digest (the transfer lane wrote it after full-read
/// verification, and an entry this lift cannot vouch for is not startable).
/// `architecture_runnable` is true by construction: the pull door refused
/// non-runnable architectures before any byte moved.
pub fn read_store_receipt_entry(model_dir: &Path) -> Option<CatalogEntry> {
    // The same vouching rules as the /api/tags projection…
    let parsed = validated_receipt(model_dir)?;
    let record = parsed.as_object()?;
    let sha256 = non_empty_string(record, "sha256")?.to_ascii_lowercase();
    if sha256.len() != 64 || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let id = model_dir.file_name()?.to_str()?.to_string();
    Some(CatalogEntry {
        id,
        tag: non_empty_string(record, "tag")?,
        label: non_empty_string(record, "label")?,
        repo: non_empty_string(record, "repo")?,
        file: non_empty_string(record, "file")?,
        quant: non_empty_string(record, "quant")?,
        size_bytes: record.get("sizeBytes")?.as_u64()?,
        sha256,
        download_url: record
            .get("sourceUrl")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        architecture_runnable: true,
        model_id: non_empty_string(record, "modelId")?,
        // A receipt names bytes, not a catalog binding: a template override is
        // found by digest in the baked catalog at launch (chat_template_launch).
        chat_template: None,
        extra_parts: split_artifact_parts(record),
    })
}

/// Receipt and registry installations share the runtime doors. Receipt tags
/// retain precedence, matching the TypeScript runtime model resolver.
pub fn list_store_runtime_entries(store_root: &Path) -> Vec<CatalogEntry> {
    ModelInventory::capture(store_root).runtime_entries()
}

/// One operation, one store. Runtime launch still resolves the artifact afresh.
pub struct ModelInventory<'a> {
    root: &'a Path,
    records: Vec<registry::InstallationRecord>,
}

impl<'a> ModelInventory<'a> {
    pub fn capture(root: &'a Path) -> Self {
        Self { root, records: registry::registry_list(root) }
    }

    pub fn root(&self) -> &Path {
        self.root
    }

    pub fn records(&self) -> &[registry::InstallationRecord] {
        &self.records
    }

    /// registry_list returns records sorted by tag. Only an exact match may
    /// redirect a preview from its receipt directory to a registered artifact.
    pub(crate) fn preview_path(&self, entry: &CatalogEntry) -> Option<PathBuf> {
        if let Some(id) = entry.id.strip_prefix("registry-") {
            let first = self.records.partition_point(|record| record.tag < entry.tag);
            if let Some(record) = self.records[first..].iter()
                .take_while(|r| r.tag == entry.tag)
                .find(|r| r.installation_id == id && r.sha256 == entry.sha256
                    && r.size_bytes == entry.size_bytes)
            {
                let path = record.artifact_path(self.root);
                let meta = fs::metadata(&path).ok()?;
                return (meta.is_file() && meta.len() == record.size_bytes).then_some(path);
            }
        }
        Some(crate::transfer::final_model_dir(self.root, entry).join(&entry.file))
    }

    pub(crate) fn runtime_entries(&self) -> Vec<CatalogEntry> {
        let mut entries: Vec<CatalogEntry> = match fs::read_dir(self.root) {
            Ok(dir_entries) => dir_entries
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.path())
                .filter(|path| path.is_dir())
                .filter_map(|path| read_store_receipt_entry(&path))
                .collect(),
            Err(_) => Vec::new(),
        };
        let mut tags: HashSet<_> = entries.iter().map(|entry| entry.tag.clone()).collect();
        for record in &self.records {
            if tags.insert(record.tag.clone()) {
                entries.push(registry_entry(record));
            }
        }
        entries.sort_by(|left, right| left.tag.cmp(&right.tag));
        entries
    }
}

pub fn registry_entry(record: &registry::InstallationRecord) -> CatalogEntry {
    let file = match &record.artifact {
        registry::InstallationArtifact::Blob { file_name, .. }
        | registry::InstallationArtifact::LegacyDir { file_name, .. } => file_name.clone(),
    };
    CatalogEntry {
        id: format!("registry-{}", record.installation_id),
        tag: record.tag.clone(),
        label: record.label.clone(),
        repo: record.provenance.repo.clone().unwrap_or_else(|| "user-import".to_string()),
        file,
        quant: "imported".to_string(),
        size_bytes: record.size_bytes,
        sha256: record.sha256.clone(),
        download_url: String::new(),
        architecture_runnable: true,
        model_id: record.model_id.clone(),
        chat_template: None,
        extra_parts: Vec::new(),
    }
}

pub fn list_store_models(store_root: &Path) -> Vec<Value> {
    let mut models: Vec<(String, Value)> = match fs::read_dir(store_root) {
        Ok(entries) => entries
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.path().is_dir())
            .filter_map(|entry| {
                let value = read_store_entry(&entry.path())?;
                let name = value.get("name")?.as_str()?.to_string();
                Some((name, value))
            })
            .collect(),
        Err(_) => Vec::new(),
    };
    // F1 registry records project into the SAME item shape as receipts; the
    // extra fields are additive so existing readers ignore them. When a legacy
    // receipt and an adopted record share a tag the receipt wins — a legacy-dir
    // record is the same bytes, and one name must never list twice.
    let mut tags: HashSet<_> = models.iter().map(|(name, _)| name.clone()).collect();
    for record in registry::registry_list(store_root) {
        if !tags.insert(record.tag.clone()) {
            continue;
        }
        let mut item = json!(TagRow {
            name: record.tag.clone(),
            size: record.size_bytes,
            modified_at: record.provenance.imported_at,
            label: record.label,
        });
        item["installationId"] = json!(record.installation_id);
        item["source"] = json!(record.provenance.source);
        models.push((record.tag.clone(), item));
    }
    models.sort_by(|left, right| left.0.cmp(&right.0));
    models.into_iter().map(|(_, value)| value).collect()
}


