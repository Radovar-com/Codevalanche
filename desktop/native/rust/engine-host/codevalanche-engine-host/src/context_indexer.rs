use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

mod cache;
use cache::{persist_snapshot, load_prior_snapshot};
use codevalanche_platform_core::{
    index::{anchor, DirectoryError},
    is_reparse as is_reparse_point,
};
use codevalanche_sha256::sha256_hex;
use serde_json::{json, Value};

const INDEX_SCHEMA_VERSION: u64 = 1;
const MAX_FILE_BYTES: u64 = 262_144;
const MAX_DEPTH: usize = 12;
const CHUNK_BYTES: usize = 1_024;
const CHUNK_OVERLAP_BYTES: usize = 128;

const BINARY_EXTENSIONS: [&str; 24] = [
    "bin", "class", "dll", "dylib", "exe", "gif", "gz", "ico", "jar", "jpeg", "jpg", "mp3", "mp4",
    "otf", "pdf", "png", "so", "tar", "ttf", "wav", "webp", "woff", "woff2", "zip",
];

const CODEVALANCHE_GENERATED_DIRS: [&str; 16] = [
    ".angular",
    ".cache",
    ".creator",
    ".codex-run",
    ".git",
    ".next",
    ".nuxt",
    ".parcel-cache",
    ".pytest_cache",
    ".svelte-kit",
    ".turbo",
    ".venv",
    ".vite",
    "__pycache__",
    "node_modules",
    "venv",
];

const CODEVALANCHE_ROOT_GENERATED_DIRS: [&str; 5] = ["build", "coverage", "dist", "out", "target"];
const CODEVALANCHE_PROTECTED_DIRS: [&str; 8] = [
    "secrets",
    "credentials",
    ".ssh",
    ".aws",
    ".azure",
    ".gnupg",
    ".kube",
    ".terraform.d",
];

#[derive(Debug, Clone)]
pub struct ContextIndexRequest {
    pub account_id: String,
    pub workspace_id: String,
    pub workspace_root: PathBuf,
    pub state_root: PathBuf,
    pub request_id: String,
    pub embedding_model: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IndexedChunk {
    pub id: String,
    pub start_byte: usize,
    pub end_byte: usize,
    pub text: String,
    pub embedding: Option<Vec<f64>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IndexedFile {
    pub path: String,
    pub content: String,
    pub content_hash: String,
    pub size_bytes: u64,
    modified_nanos: u128,
    pub chunks: Vec<IndexedChunk>,
}

#[derive(Debug, Clone)]
pub struct ContextIndexSnapshot {
    pub account_id: String,
    pub workspace_id: String,
    pub workspace_root: String,
    pub request_id: String,
    pub embedding_model: Option<String>,
    pub root_hash: String,
    pub files: Vec<IndexedFile>,
    pub indexed_file_count: usize,
    pub reused_file_count: usize,
    pub removed_file_count: usize,
    pub ignored_path_count: usize,
    pub binary_file_count: usize,
    pub refused_escape_count: usize,
    pub recovered: bool,
}

impl ContextIndexSnapshot {
    pub fn to_document(&self) -> Value {
        json!({
            "ok": true,
            "schemaVersion": INDEX_SCHEMA_VERSION,
            "implementation": "rust_engine_host_context_indexer",
            "accountId": self.account_id,
            "workspaceId": self.workspace_id,
            "workspaceRoot": self.workspace_root,
            "requestId": self.request_id,
            "embeddingModel": self.embedding_model,
            "rootHash": self.root_hash,
            "indexedFileCount": self.indexed_file_count,
            "reusedFileCount": self.reused_file_count,
            "removedFileCount": self.removed_file_count,
            "ignoredPathCount": self.ignored_path_count,
            "binaryFileCount": self.binary_file_count,
            "refusedEscapeCount": self.refused_escape_count,
            "recovered": self.recovered,
            "files": self.files.iter().map(indexed_file_document).collect::<Vec<_>>(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextIndexError {
    pub code: &'static str,
    pub detail: String,
}

impl ContextIndexError {
    pub(crate) fn new(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: detail.into(),
        }
    }
}

pub trait EmbeddingProvider {
    fn embed(&mut self, model: &str, inputs: &[String])
        -> Result<Vec<Vec<f64>>, ContextIndexError>;
}

struct ScanState<'a> {
    root: &'a Path,
    ignores: IgnoreRules,
    prior: HashMap<String, IndexedFile>,
    files: BTreeMap<String, IndexedFile>,
    seen_paths: HashSet<String>,
    changed_paths: Vec<String>,
    indexed: usize,
    reused: usize,
    ignored: usize,
    binary: usize,
    refused_escape: usize,
}

pub fn index_workspace<F>(
    request: ContextIndexRequest,
    cancelled: F,
    embeddings: Option<&mut dyn EmbeddingProvider>,
) -> Result<ContextIndexSnapshot, ContextIndexError>
where
    F: Fn() -> bool,
{
    validate_identity("accountId", &request.account_id)?;
    validate_identity("workspaceId", &request.workspace_id)?;
    validate_identity("requestId", &request.request_id)?;
    if cancelled() {
        return Err(ContextIndexError::new(
            "context_index_cancelled",
            "cancelled before scan",
        ));
    }

    let requested_root_metadata =
        fs::symlink_metadata(&request.workspace_root).map_err(io_error)?;
    if requested_root_metadata.file_type().is_symlink()
        || is_reparse_point(&requested_root_metadata)
    {
        return Err(ContextIndexError::new(
            "context_index_workspace_root_refused",
            "workspace root may not be a symlink or junction",
        ));
    }
    let root = fs::canonicalize(&request.workspace_root).map_err(|error| {
        ContextIndexError::new("context_index_workspace_unavailable", error.to_string())
    })?;
    let root_metadata = fs::symlink_metadata(&root).map_err(io_error)?;
    if !root_metadata.is_dir() || is_reparse_point(&root_metadata) {
        return Err(ContextIndexError::new(
            "context_index_workspace_root_refused",
            "workspace root must be a concrete directory",
        ));
    }

    let state_key =
        sha256_hex(format!("{}\0{}", request.account_id, request.workspace_id).as_bytes());
    let state_dir = request.state_root.join(state_key);
    // Check existing ancestors too: an existing plain leaf below a junction
    // must not grant access to another tree. Never enumerate the profile.
    let _state_anchor = anchor(&request.state_root, &state_dir).map_err(|error| match error {
        DirectoryError::Io(e) => io_error(e),
        DirectoryError::Refused(path) => ContextIndexError::new("context_index_state_escape_refused", normalize_path(&path)),
    })?;
    let requested_embedding_model = request
        .embedding_model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .map(str::to_string);
    let (prior_snapshot, recovered) = load_prior_snapshot(
        &state_dir,
        &request.account_id,
        &request.workspace_id,
        &root,
    );
    let prior_hash = prior_snapshot.as_ref().map(|prior| prior.root_hash.clone());
    let embedding_model_changed = prior_snapshot
        .as_ref()
        .map(|snapshot| snapshot.embedding_model.as_ref() != requested_embedding_model.as_ref())
        .unwrap_or(false);
    let prior_files = prior_snapshot
        .map(|snapshot| {
            snapshot
                .files
                .into_iter()
                .map(|mut file| {
                    if embedding_model_changed {
                        for chunk in &mut file.chunks {
                            chunk.embedding = None;
                        }
                    }
                    (file.path.clone(), file)
                })
                .collect()
        })
        .unwrap_or_default();
    let ignores = IgnoreRules::load(&root)?;
    let mut scan = ScanState {
        root: &root,
        ignores,
        prior: prior_files,
        files: BTreeMap::new(),
        seen_paths: HashSet::new(),
        changed_paths: Vec::new(),
        indexed: 0,
        reused: 0,
        ignored: 0,
        binary: 0,
        refused_escape: 0,
    };
    scan_directory(&mut scan, Path::new(""), 0, &cancelled)?;

    if embedding_model_changed && requested_embedding_model.is_some() {
        scan.changed_paths = scan.files.keys().cloned().collect();
    }

    if let (Some(model), Some(provider)) = (requested_embedding_model.as_deref(), embeddings) {
        embed_changed_chunks(&mut scan, model, provider, &cancelled)?;
    }
    if cancelled() {
        return Err(ContextIndexError::new(
            "context_index_cancelled",
            "cancelled before commit",
        ));
    }

    let removed = scan
        .prior
        .keys()
        .filter(|path| !scan.seen_paths.contains(*path))
        .count();
    let files = scan.files.into_values().collect::<Vec<_>>();
    let root_hash = root_hash(&files);
    let snapshot = ContextIndexSnapshot {
        account_id: request.account_id,
        workspace_id: request.workspace_id,
        workspace_root: normalize_path(&root),
        request_id: request.request_id,
        embedding_model: requested_embedding_model,
        root_hash,
        files,
        indexed_file_count: scan.indexed,
        reused_file_count: scan.reused,
        removed_file_count: removed,
        ignored_path_count: scan.ignored,
        binary_file_count: scan.binary,
        refused_escape_count: scan.refused_escape,
        recovered,
    };
    // Request IDs describe responses. They do not invalidate cached files.
    if recovered || embedding_model_changed || snapshot.indexed_file_count != 0
        || prior_hash.as_ref() != Some(&snapshot.root_hash)
    {
        persist_snapshot(&state_dir, &snapshot)?;
    }
    Ok(snapshot)
}

fn scan_directory<F>(
    scan: &mut ScanState<'_>,
    relative_dir: &Path,
    depth: usize,
    cancelled: &F,
) -> Result<(), ContextIndexError>
where
    F: Fn() -> bool,
{
    if cancelled() {
        return Err(ContextIndexError::new(
            "context_index_cancelled",
            "cancelled during scan",
        ));
    }
    let absolute_dir = scan.root.join(relative_dir);
    let mut entries = fs::read_dir(&absolute_dir)
        .map_err(io_error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(io_error)?;
    entries.sort_by_key(|entry| entry.file_name());

    for entry in entries {
        if cancelled() {
            return Err(ContextIndexError::new(
                "context_index_cancelled",
                "cancelled during scan",
            ));
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let relative = relative_dir.join(&name);
        let normalized = normalize_relative(&relative);
        let metadata = fs::symlink_metadata(entry.path()).map_err(io_error)?;
        if metadata.file_type().is_symlink() || is_reparse_point(&metadata) {
            scan.refused_escape += 1;
            continue;
        }
        if metadata.is_dir() {
            if codevalanche_refuses_directory(&name, relative_dir)
                || scan.ignores.ignored(&normalized, true)
            {
                scan.ignored += 1;
                continue;
            }
            if depth < MAX_DEPTH {
                scan_directory(scan, &relative, depth + 1, cancelled)?;
            } else {
                scan.ignored += 1;
            }
            continue;
        }
        if !metadata.is_file()
            || codevalanche_refuses_file(&normalized)
            || scan.ignores.ignored(&normalized, false)
        {
            scan.ignored += 1;
            continue;
        }
        scan.seen_paths.insert(normalized.clone());
        if metadata.len() > MAX_FILE_BYTES {
            scan.ignored += 1;
            continue;
        }
        if binary_extension(&relative) {
            scan.binary += 1;
            continue;
        }
        let modified_nanos = modified_nanos(&metadata);
        if let Some(prior) = scan.prior.get(&normalized) {
            if prior.size_bytes == metadata.len() && prior.modified_nanos == modified_nanos {
                scan.files.insert(normalized, prior.clone());
                scan.reused += 1;
                continue;
            }
        }
        let bytes = fs::read(entry.path()).map_err(io_error)?;
        if bytes.iter().take(1024).any(|byte| *byte == 0) {
            scan.binary += 1;
            continue;
        }
        let content = String::from_utf8(bytes).map_err(|_| {
            ContextIndexError::new("context_index_binary_refused", normalized.clone())
        });
        let Ok(content) = content else {
            scan.binary += 1;
            continue;
        };
        let content_hash = sha256_hex(content.as_bytes());
        let chunks = deterministic_chunks(&normalized, &content);
        scan.changed_paths.push(normalized.clone());
        scan.files.insert(
            normalized.clone(),
            IndexedFile {
                path: normalized,
                content,
                content_hash,
                size_bytes: metadata.len(),
                modified_nanos,
                chunks,
            },
        );
        scan.indexed += 1;
    }
    Ok(())
}

fn embed_changed_chunks<F>(
    scan: &mut ScanState<'_>,
    model: &str,
    provider: &mut dyn EmbeddingProvider,
    cancelled: &F,
) -> Result<(), ContextIndexError>
where
    F: Fn() -> bool,
{
    for path in scan.changed_paths.clone() {
        if cancelled() {
            return Err(ContextIndexError::new(
                "context_index_cancelled",
                "cancelled before embeddings",
            ));
        }
        let file = scan
            .files
            .get_mut(&path)
            .expect("changed path must be indexed");
        if file.chunks.is_empty() {
            continue;
        }
        let inputs = file
            .chunks
            .iter()
            .map(|chunk| chunk.text.clone())
            .collect::<Vec<_>>();
        let vectors = provider.embed(model, &inputs)?;
        if vectors.len() != file.chunks.len() || vectors.iter().any(|vector| vector.is_empty()) {
            return Err(ContextIndexError::new(
                "context_index_embedding_shape_invalid",
                path,
            ));
        }
        for (chunk, vector) in file.chunks.iter_mut().zip(vectors) {
            chunk.embedding = Some(vector);
        }
    }
    Ok(())
}

fn deterministic_chunks(path: &str, content: &str) -> Vec<IndexedChunk> {
    if content.is_empty() {
        return Vec::new();
    }
    let mut chunks = Vec::new();
    let mut start = 0;
    while start < content.len() {
        while !content.is_char_boundary(start) {
            start += 1;
        }
        let mut end = (start + CHUNK_BYTES).min(content.len());
        while end > start && !content.is_char_boundary(end) {
            end -= 1;
        }
        if end == start {
            end = content[start..]
                .char_indices()
                .nth(1)
                .map(|(offset, _)| start + offset)
                .unwrap_or(content.len());
        }
        let text = content[start..end].to_string();
        let id = sha256_hex(format!("{path}\0{start}\0{end}\0{text}").as_bytes());
        chunks.push(IndexedChunk {
            id,
            start_byte: start,
            end_byte: end,
            text,
            embedding: None,
        });
        if end == content.len() {
            break;
        }
        start = end.saturating_sub(CHUNK_OVERLAP_BYTES);
        while start < end && !content.is_char_boundary(start) {
            start += 1;
        }
    }
    chunks
}

#[derive(Default)]
struct IgnoreRules {
    patterns: Vec<IgnorePattern>,
}

struct IgnorePattern {
    pattern: String,
    negated: bool,
    directory_only: bool,
    anchored: bool,
}

impl IgnoreRules {
    fn load(root: &Path) -> Result<Self, ContextIndexError> {
        let mut rules = Self::default();
        for name in [".gitignore", ".creatorignore", ".creatorindexingignore"] {
            let path = root.join(name);
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(io_error(error)),
            };
            if metadata.file_type().is_symlink()
                || is_reparse_point(&metadata)
                || !metadata.is_file()
            {
                continue;
            }
            let content = fs::read_to_string(path).map_err(io_error)?;
            for raw in content.lines() {
                let line = raw.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                let negated = line.starts_with('!');
                let mut pattern = line.trim_start_matches('!').replace('\\', "/");
                let anchored = pattern.starts_with('/');
                pattern = pattern.trim_start_matches('/').to_string();
                let directory_only = pattern.ends_with('/');
                pattern = pattern.trim_end_matches('/').to_string();
                if !pattern.is_empty() {
                    rules.patterns.push(IgnorePattern {
                        pattern,
                        negated,
                        directory_only,
                        anchored,
                    });
                }
            }
        }
        Ok(rules)
    }

    fn ignored(&self, path: &str, directory: bool) -> bool {
        let mut ignored = false;
        for rule in &self.patterns {
            if rule.directory_only && !directory {
                continue;
            }
            let matches = if rule.anchored || rule.pattern.contains('/') {
                wildcard_match(&rule.pattern, path)
            } else {
                path.split('/')
                    .any(|segment| wildcard_match(&rule.pattern, segment))
            };
            if matches {
                ignored = !rule.negated;
            }
        }
        ignored
    }
}

fn wildcard_match(pattern: &str, value: &str) -> bool {
    let pattern = pattern.as_bytes();
    let value = value.as_bytes();
    let (mut p, mut v, mut star, mut checkpoint) = (0usize, 0usize, None, 0usize);
    while v < value.len() {
        if p < pattern.len() && (pattern[p] == b'?' || pattern[p] == value[v]) {
            p += 1;
            v += 1;
        } else if p < pattern.len() && pattern[p] == b'*' {
            star = Some(p);
            p += 1;
            checkpoint = v;
        } else if let Some(star_index) = star {
            p = star_index + 1;
            checkpoint += 1;
            v = checkpoint;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == b'*' {
        p += 1;
    }
    p == pattern.len()
}

fn codevalanche_refuses_directory(name: &str, parent: &Path) -> bool {
    let lower = name.to_ascii_lowercase();
    CODEVALANCHE_GENERATED_DIRS.contains(&lower.as_str())
        || CODEVALANCHE_PROTECTED_DIRS.contains(&lower.as_str())
        || (parent.as_os_str().is_empty() && CODEVALANCHE_ROOT_GENERATED_DIRS.contains(&lower.as_str()))
}

fn codevalanche_refuses_file(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    let segments = lower.split('/').collect::<Vec<_>>();
    name == ".env"
        || (name.starts_with(".env.")
            && ![".env.example", ".env.sample", ".env.template"].contains(&name))
        || [
            ".envrc",
            ".npmrc",
            ".pypirc",
            ".netrc",
            ".git-credentials",
            ".gitconfig",
        ]
        .contains(&name)
        || ["pem", "key", "p12", "pfx", "p8", "jks", "keystore"]
            .iter()
            .any(|extension| name.ends_with(&format!(".{extension}")))
        || name.ends_with(".tfstate")
        || name.ends_with(".tfstate.backup")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.starts_with("id_ecdsa")
        || name.starts_with("id_dsa")
        || segments.windows(2).any(|pair| {
            matches!(
                pair,
                [".config", "gcloud"] | [".config", "gh"] | [".docker", "config.json"]
            )
        })
}

fn binary_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| BINARY_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn indexed_file_document(file: &IndexedFile) -> Value {
    json!({
        "path": file.path,
        "content": file.content,
        "contentHash": file.content_hash,
        "sizeBytes": file.size_bytes,
        "modifiedNanos": file.modified_nanos.to_string(),
        "chunks": file.chunks.iter().map(|chunk| json!({
            "id": chunk.id,
            "startByte": chunk.start_byte,
            "endByte": chunk.end_byte,
            "text": chunk.text,
            "embedding": chunk.embedding,
        })).collect::<Vec<_>>(),
    })
}

fn read_snapshot_state(value: Value) -> Option<ContextIndexSnapshot> {
    if value.get("schemaVersion")?.as_u64()? != INDEX_SCHEMA_VERSION {
        return None;
    }
    let files = value
        .get("files")?
        .as_array()?
        .iter()
        .map(read_indexed_file)
        .collect::<Option<Vec<_>>>()?;
    Some(ContextIndexSnapshot {
        account_id: value.get("accountId")?.as_str()?.to_string(),
        workspace_id: value.get("workspaceId")?.as_str()?.to_string(),
        workspace_root: value.get("workspaceRoot")?.as_str()?.to_string(),
        request_id: value.get("requestId")?.as_str()?.to_string(),
        embedding_model: match value.get("embeddingModel") {
            Some(Value::String(model)) if !model.trim().is_empty() => Some(model.to_string()),
            Some(Value::Null) | None => None,
            _ => return None,
        },
        root_hash: value.get("rootHash")?.as_str()?.to_string(),
        files,
        indexed_file_count: 0,
        reused_file_count: 0,
        removed_file_count: 0,
        ignored_path_count: 0,
        binary_file_count: 0,
        refused_escape_count: 0,
        recovered: false,
    })
}

fn read_indexed_file(value: &Value) -> Option<IndexedFile> {
    Some(IndexedFile {
        path: value.get("path")?.as_str()?.to_string(),
        content: value.get("content")?.as_str()?.to_string(),
        content_hash: value.get("contentHash")?.as_str()?.to_string(),
        size_bytes: value.get("sizeBytes")?.as_u64()?,
        modified_nanos: value.get("modifiedNanos")?.as_str()?.parse().ok()?,
        chunks: value
            .get("chunks")?
            .as_array()?
            .iter()
            .map(read_indexed_chunk)
            .collect::<Option<Vec<_>>>()?,
    })
}

fn read_indexed_chunk(value: &Value) -> Option<IndexedChunk> {
    let embedding = match value.get("embedding") {
        Some(Value::Array(values)) => Some(
            values
                .iter()
                .map(Value::as_f64)
                .collect::<Option<Vec<_>>>()?,
        ),
        Some(Value::Null) | None => None,
        _ => return None,
    };
    Some(IndexedChunk {
        id: value.get("id")?.as_str()?.to_string(),
        start_byte: value.get("startByte")?.as_u64()?.try_into().ok()?,
        end_byte: value.get("endByte")?.as_u64()?.try_into().ok()?,
        text: value.get("text")?.as_str()?.to_string(),
        embedding,
    })
}

fn root_hash(files: &[IndexedFile]) -> String {
    let material = files
        .iter()
        .map(|file| format!("{}\0{}\0{}", file.path, file.size_bytes, file.content_hash))
        .collect::<Vec<_>>()
        .join("\n");
    sha256_hex(material.as_bytes())
}

fn validate_identity(field: &'static str, value: &str) -> Result<(), ContextIndexError> {
    if value.trim().is_empty() || value.len() > 240 || value.chars().any(char::is_control) {
        return Err(ContextIndexError::new(
            "context_index_identity_refused",
            field,
        ));
    }
    Ok(())
}

fn modified_nanos(metadata: &fs::Metadata) -> u128 {
    metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

fn normalize_relative(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn normalize_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn io_error(error: std::io::Error) -> ContextIndexError {
    ContextIndexError::new("context_index_io_failed", error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn unchanged_workspace_is_reused_and_one_change_invalidates_only_that_file() {
        let fixture = TestFixture::new("incremental");
        fixture.write("src/a.rs", "fn a() {}\n");
        fixture.write("src/b.rs", "fn b() {}\n");

        let first = index_workspace(fixture.request("first"), || false, None).unwrap();
        assert_eq!(first.indexed_file_count, 2);
        assert_eq!(first.reused_file_count, 0);

        let unchanged = index_workspace(fixture.request("unchanged"), || false, None).unwrap();
        assert_eq!(unchanged.indexed_file_count, 0);
        assert_eq!(unchanged.reused_file_count, 2);
        assert_eq!(unchanged.root_hash, first.root_hash);

        fixture.write("src/b.rs", "fn b() { println!(\"changed\"); }\n");
        let changed = index_workspace(fixture.request("changed"), || false, None).unwrap();
        assert_eq!(changed.indexed_file_count, 1);
        assert_eq!(changed.reused_file_count, 1);
        assert_ne!(changed.root_hash, first.root_hash);
        assert_eq!(
            changed
                .files
                .iter()
                .map(|file| file.path.as_str())
                .collect::<Vec<_>>(),
            vec!["src/a.rs", "src/b.rs"],
        );
    }

    #[test]
    fn codevalanche_rules_ignore_binary_and_symlink_paths_and_chunks_are_stable() {
        let fixture = TestFixture::new("rules");
        fixture.write(".gitignore", "ignored.txt\n");
        fixture.write("ignored.txt", "ignored\n");
        fixture.write(".creatorignore", "private/**\n");
        fixture.write("private/secret.txt", "secret\n");
        fixture.write("asset.png", "not-even-sniffed");
        fixture.write("src/large.txt", &"abcdef".repeat(400));
        fixture.write(".env", "TOKEN=secret\n");
        fixture.make_symlink("src/large.txt", "escape.txt");

        let first = index_workspace(fixture.request("rules-one"), || false, None).unwrap();
        assert_eq!(
            first
                .files
                .iter()
                .map(|file| file.path.as_str())
                .collect::<Vec<_>>(),
            vec![".creatorignore", ".gitignore", "src/large.txt",]
        );
        assert_eq!(first.binary_file_count, 1);
        assert_eq!(first.refused_escape_count, 1);
        let chunk_ids = first
            .files
            .last()
            .unwrap()
            .chunks
            .iter()
            .map(|chunk| chunk.id.clone())
            .collect::<Vec<_>>();

        let restarted = index_workspace(fixture.request("rules-two"), || false, None).unwrap();
        assert_eq!(
            restarted
                .files
                .last()
                .unwrap()
                .chunks
                .iter()
                .map(|chunk| chunk.id.clone())
                .collect::<Vec<_>>(),
            chunk_ids
        );
        assert_eq!(restarted.reused_file_count, 3);
    }

    #[test]
    fn cancellation_does_not_replace_the_last_consistent_snapshot_and_previous_recovers() {
        let fixture = TestFixture::new("recovery");
        fixture.write("a.txt", "before\n");
        let first = index_workspace(fixture.request("before"), || false, None).unwrap();
        fixture.write("a.txt", "after\n");
        let cancelled = index_workspace(fixture.request("cancel"), || true, None).unwrap_err();
        assert_eq!(cancelled.code, "context_index_cancelled");

        let state_dir = fixture.state.join(sha256_hex(b"account-a\0workspace-a"));
        fs::rename(
            state_dir.join("index-v1.json"),
            state_dir.join("index-v1.previous.json"),
        )
        .unwrap();
        let recovered = index_workspace(fixture.request("restart"), || false, None).unwrap();
        assert!(recovered.recovered);
        assert_ne!(recovered.root_hash, first.root_hash);
        assert_eq!(recovered.files[0].content, "after\n");
    }

    #[test]
    fn changed_chunks_use_the_engine_host_embedding_seam_and_are_isolated_by_account() {
        let fixture = TestFixture::new("embedding");
        fixture.write("a.txt", "alpha\n");
        let mut provider = FakeEmbeddings {
            calls: 0,
            expected_model: "embedding-model",
        };
        let mut request = fixture.request("embed");
        request.embedding_model = Some("embedding-model".to_string());
        let embedded = index_workspace(request, || false, Some(&mut provider)).unwrap();
        assert_eq!(provider.calls, 1);
        assert_eq!(embedded.files[0].chunks[0].embedding, Some(vec![5.0]));

        let mut replacement_provider = FakeEmbeddings {
            calls: 0,
            expected_model: "embedding-model-v2",
        };
        let mut replacement = fixture.request("embed-v2");
        replacement.embedding_model = Some("embedding-model-v2".to_string());
        let refreshed =
            index_workspace(replacement, || false, Some(&mut replacement_provider)).unwrap();
        assert_eq!(replacement_provider.calls, 1);
        assert_eq!(refreshed.reused_file_count, 1);

        let mut other = fixture.request("other-account");
        other.account_id = "account-b".to_string();
        let isolated = index_workspace(other, || false, None).unwrap();
        assert_eq!(isolated.indexed_file_count, 1);
        assert_eq!(isolated.reused_file_count, 0);
    }

    mod disk_budget;

    struct FakeEmbeddings {
        calls: usize,
        expected_model: &'static str,
    }

    impl EmbeddingProvider for FakeEmbeddings {
        fn embed(
            &mut self,
            model: &str,
            inputs: &[String],
        ) -> Result<Vec<Vec<f64>>, ContextIndexError> {
            assert_eq!(model, self.expected_model);
            self.calls += 1;
            Ok(inputs
                .iter()
                .map(|input| vec![input.trim().len() as f64])
                .collect())
        }
    }

    struct TestFixture {
        root: std::path::PathBuf,
        state: std::path::PathBuf,
    }

    impl TestFixture {
        fn new(label: &str) -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let base = std::env::temp_dir().join(format!(
                "codevalanche-context-indexer-{label}-{}-{nonce}",
                std::process::id(),
            ));
            let root = base.join("workspace");
            let state = base.join("state");
            fs::create_dir_all(&root).unwrap();
            Self { root, state }
        }

        fn write(&self, relative: &str, content: &str) {
            let path = self.root.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, content).unwrap();
        }

        fn make_symlink(&self, target: &str, link: &str) {
            codevalanche_platform_core::symlink_file(self.root.join(target), self.root.join(link)).unwrap();
        }

        fn request(&self, request_id: &str) -> ContextIndexRequest {
            ContextIndexRequest {
                account_id: "account-a".to_string(),
                workspace_id: "workspace-a".to_string(),
                workspace_root: self.root.clone(),
                state_root: self.state.clone(),
                request_id: request_id.to_string(),
                embedding_model: None,
            }
        }
    }

    impl Drop for TestFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.root.parent().unwrap());
        }
    }
}
