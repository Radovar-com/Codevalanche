//! Workspace manifests for external agent turns. Content stays in the journal's blob store.

use crate::capability::{file_meta, HeldFolder, WorkspaceFs};
use crate::meta::FileKind;
use crate::{blobs::BlobStore, FsError, FsErrorCode, FsLimits, FsResult};
use codevalanche_text_glob::{compile_glob, Glob, GlobOptions, TextLimits};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[path = "turn_tree_files.rs"]
pub(crate) mod files;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum NodeKind {
    File,
    Directory,
    Symlink,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Node {
    pub kind: NodeKind,
    pub blob: Option<String>,
    pub target: Option<PathBuf>,
    pub read_only: bool,
    pub executable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unix_mode: Option<u32>,
    #[serde(default)]
    pub symlink_directory: bool,
}
pub(crate) type Tree = BTreeMap<PathBuf, Node>;
/// n10-G2b: size and modification time of each file outside a zone turn's
/// zone. No content: only "did it change", never undo.
pub(crate) type Stamps = BTreeMap<PathBuf, (u64, Option<i64>)>;

/// One path component, compared without letter case (G2b.2: `Src/A` and
/// `src/a` are the same place on Windows, and a zone is the agent's word).
fn same_part(a: &std::ffi::OsStr, b: &std::ffi::OsStr) -> bool {
    match (a.to_str(), b.to_str()) {
        (Some(a), Some(b)) => a.to_lowercase() == b.to_lowercase(),
        _ => a == b,
    }
}
fn parts(path: &Path) -> Vec<&std::ffi::OsStr> {
    path.components().filter_map(|c| match c {
        std::path::Component::Normal(name) => Some(name),
        _ => None,
    }).collect()
}
/// Whether `prefix` is `path` or one of its folders, by components.
pub(crate) fn path_starts_with(path: &Path, prefix: &Path) -> bool {
    let (path, prefix) = (parts(path), parts(prefix));
    prefix.len() <= path.len() && prefix.iter().zip(&path).all(|(a, b)| same_part(a, b))
}
/// n10-G2b: `path` is inside the zone (an empty zone is the whole folder).
pub fn in_scope(path: &Path, scope: &[PathBuf]) -> bool {
    scope.is_empty() || scope.iter().any(|zone| path_starts_with(path, zone))
}
/// n10-G2b.2: two zones overlap when a path of one is a path of the other or
/// one of its folders; an empty zone is the whole folder.
pub fn scopes_overlap(a: &[PathBuf], b: &[PathBuf]) -> bool {
    a.is_empty() || b.is_empty()
        || a.iter().any(|x| b.iter().any(|y| path_starts_with(x, y) || path_starts_with(y, x)))
}
/// App-owned entries at this workspace's root are outside an agent turn.
/// Keep this lexical: never follow links to decide whether history may touch a
/// path, and keep similarly named or nested user folders in the snapshot.
pub(crate) fn is_internal_path(path: &Path) -> bool {
    let first = path.components().find(|part| *part != std::path::Component::CurDir);
    let Some(std::path::Component::Normal(name)) = first else { return false };
    let Some(name) = name.to_str() else { return false };
    [".creator", ".creator-worktrees"].iter().any(|reserved| {
        #[cfg(windows)]
        { name.eq_ignore_ascii_case(reserved) }
        #[cfg(not(windows))]
        { name == *reserved }
    })
}
/// Paths left out of a snapshot because they changed, appeared or vanished
/// while it was taken, or are sockets, pipes or devices. Undo never touches
/// them or anything below them.
#[path = "turn_volatile.rs"]
pub(crate) mod volatile;
pub(crate) use volatile::Volatile;
pub(crate) fn is_volatile(volatile: &Volatile, path: &Path) -> bool {
    volatile.covers(path)
}
/// A per-path race or an uncapturable kind excludes that path, never the turn.
pub(crate) fn volatile_error(error: &FsError) -> bool {
    matches!(
        error.code,
        FsErrorCode::StaleBaseline
            | FsErrorCode::NotFound
            | FsErrorCode::WrongKind
            | FsErrorCode::UnexpectedLink
            | FsErrorCode::PermissionDenied
    )
}
/// How long a turn may spend on its opening snapshot. The capture runs under
/// the folder's turn lock before the agent starts, so a very large work folder
/// must lose its undo history, never the agent, Stop or the conversation.
pub(crate) const TURN_BEGIN_CAPTURE_LIMIT: Duration = Duration::from_secs(15);
const TIME_LIMIT: &str = "turn snapshot exceeds the workspace time limit";
/// The capture stopped because its time was over or could not be enough, not for room.
pub(crate) fn out_of_time(error: &FsError) -> bool {
    error.code == FsErrorCode::LimitExceeded && error.detail == TIME_LIMIT
}
/// The limit a turn's opening snapshot runs under. Tests on this thread may
/// shorten it to prove every begin path carries it.
pub(crate) fn turn_begin_capture_limit() -> Duration {
    #[cfg(test)]
    if let Some(limit) = BEGIN_CAPTURE_LIMIT_OVERRIDE.with(std::cell::Cell::get) {
        return limit;
    }
    TURN_BEGIN_CAPTURE_LIMIT
}
#[cfg(test)]
thread_local! {
    pub(crate) static BEGIN_CAPTURE_LIMIT_OVERRIDE: std::cell::Cell<Option<Duration>> = const { std::cell::Cell::new(None) };
}
struct CaptureBudget {
    remaining: u64,
    disk_exhausted: bool,
    deadline: Option<Instant>,
    volatile: Volatile,
    /// Set when copies made ahead of a turn are no longer waited for.
    stop: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
}

#[cfg(test)]
pub(crate) fn capture(root: &Path, blobs: &BlobStore, limits: &FsLimits) -> FsResult<Tree> {
    capture_fs(&WorkspaceFs::open(root)?, blobs, limits)
}
#[cfg(test)]
pub(crate) fn capture_fs(
    filesystem: &WorkspaceFs,
    blobs: &BlobStore,
    limits: &FsLimits,
) -> FsResult<Tree> {
    capture_fs_with_budget_status(filesystem, blobs, limits, None).0.map(|(tree, _)| tree)
}
#[cfg(test)]
pub(crate) fn capture_fs_with_budget_status(
    filesystem: &WorkspaceFs,
    blobs: &BlobStore,
    limits: &FsLimits,
    deadline: Option<Instant>,
) -> (FsResult<(Tree, Volatile)>, bool) {
    let (result, exhausted) = capture_scoped_with_budget_status(filesystem, blobs, limits, deadline, &[], true);
    (result.map(|(tree, volatile, _)| (tree, volatile)), exhausted)
}
/// n10-G2b: the tree of `scope` only (contents, for undo), and the stamps of
/// every other file (to see what changed elsewhere). An empty scope is the
/// whole folder, exactly as before, with no stamps.
pub(crate) fn capture_scoped_with_budget_status(
    filesystem: &WorkspaceFs,
    blobs: &BlobStore,
    limits: &FsLimits,
    deadline: Option<Instant>,
    scope: &[PathBuf],
    watch_outside: bool,
) -> (FsResult<(Tree, Volatile, Stamps)>, bool) {
    let bytes = match blobs.size_bytes() { Ok(bytes) => bytes, Err(error) => return (Err(error), false) };
    let mut tree = Tree::new();
    let mut stamps = Stamps::new();
    let mut visited = 0;
    let mut budget = CaptureBudget { remaining: limits.max_blob_store_bytes.saturating_sub(bytes), disk_exhausted: false, deadline, volatile: Volatile::new(), stop: None };
    let mut walker = Walker { filesystem, blobs, limits, scope, watch_outside, visited: &mut visited, budget: &mut budget, tree: &mut tree, stamps: &mut stamps, files: Vec::new() };
    let result = walker.walk(Path::new(""), &[]);
    let files = std::mem::take(&mut walker.files);
    let result = result.and_then(|()| files::read_files(filesystem, blobs, limits, &files, &mut budget, &mut tree));
    (result.map(|()| (tree, budget.volatile, stamps)), budget.disk_exhausted)
}

/// The files a turn would copy, or none when they are too many or too large.
pub(crate) fn files_to_prepare(
    filesystem: &WorkspaceFs,
    blobs: &BlobStore,
    limits: &FsLimits,
    stop: &std::sync::Arc<std::sync::atomic::AtomicBool>,
    most_files: usize,
    most_bytes: u64,
) -> FsResult<Option<Vec<PathBuf>>> {
    let (mut tree, mut stamps, mut visited) = (Tree::new(), Stamps::new(), 0);
    let deadline = Some(Instant::now() + TURN_BEGIN_CAPTURE_LIMIT);
    let mut budget = CaptureBudget { remaining: 0, disk_exhausted: false, deadline, volatile: Volatile::new(), stop: Some(stop.clone()) };
    let mut walker = Walker { filesystem, blobs, limits, scope: &[], watch_outside: true, visited: &mut visited, budget: &mut budget, tree: &mut tree, stamps: &mut stamps, files: Vec::new() };
    walker.walk(Path::new(""), &[])?;
    let files = std::mem::take(&mut walker.files);
    if files.len() > most_files {
        return Ok(None);
    }
    let mut bytes = 0u64;
    for path in &files {
        if stop.load(std::sync::atomic::Ordering::Acquire) {
            return Err(FsError::limit_exceeded("a turn began in the folder being prepared"));
        }
        if let Ok(Some(metadata)) = filesystem.metadata(path) {
            bytes = bytes.saturating_add(file_meta(&metadata).size);
        }
        if bytes > most_bytes {
            return Ok(None);
        }
    }
    Ok(Some(files))
}

pub(crate) fn read_node(
    filesystem: &WorkspaceFs,
    path: &Path,
    blobs: &BlobStore,
    limits: &FsLimits,
) -> FsResult<Option<Node>> {
    let mut budget = CaptureBudget { remaining: limits.max_blob_store_bytes.saturating_sub(blobs.size_bytes()?), disk_exhausted: false, deadline: None, volatile: Volatile::new(), stop: None };
    read_node_with_budget(filesystem, path, blobs, limits, &mut budget)
}

fn read_node_with_budget(
    filesystem: &WorkspaceFs,
    path: &Path,
    blobs: &BlobStore,
    limits: &FsLimits,
    budget: &mut CaptureBudget,
) -> FsResult<Option<Node>> {
    read_with(filesystem, path, &mut None, |file, _| {
        blobs.put_open_file_with_budget_status(file, limits, &mut budget.remaining, path, &mut budget.disk_exhausted)
    })
}

/// The same as `read_node`, for a comparison: it keeps no copy.
pub(crate) fn inspect_node(filesystem: &WorkspaceFs, path: &Path, limits: &FsLimits) -> FsResult<Option<Node>> {
    read_with(filesystem, path, &mut None, |file, _| inspect_file(file, limits, path))
}

/// The digest of an open file, without keeping a copy of it. Reads from its start.
pub(crate) fn inspect_file(file: &mut std::fs::File, limits: &FsLimits, path: &Path) -> FsResult<String> {
    let before = file.metadata().map_err(|error| crate::capability::io_error(error, path))?;
    let digest = crate::blobs::stream_hashed(file, None, limits, path)?;
    crate::blobs::check_open_file_unchanged(file, &before, path)?;
    Ok(digest)
}

fn read_with(
    filesystem: &WorkspaceFs,
    path: &Path,
    folder: &mut HeldFolder,
    digest: impl FnOnce(&mut std::fs::File, u64) -> FsResult<String>,
) -> FsResult<Option<Node>> {
    let Some(metadata) = filesystem.metadata_in(path, folder)? else { return Ok(None) };
    let meta = file_meta(&metadata);
    let (kind, blob, target) = match meta.kind {
        FileKind::Absent => return Ok(None),
        FileKind::File => {
            let mut file = filesystem.open_file_in(path, folder)?;
            let opened = cap_std::fs::Metadata::from_just_metadata(
                file.metadata().map_err(|error| crate::capability::io_error(error, path))?,
            );
            if !meta.matches(&file_meta(&opened)) {
                return Err(FsError::stale_baseline(
                    path,
                    "file changed while opening retained snapshot handle",
                ));
            }
            (
                NodeKind::File,
                Some(digest(&mut file, meta.size)?),
                None,
            )
        }
        FileKind::Directory => (NodeKind::Directory, None, None),
        FileKind::Symlink => {
            let target = filesystem.read_link(path)?;
            if target.to_str().is_none() {
                return Err(FsError::invalid_path(
                    path,
                    "symlink target cannot be represented in the turn manifest",
                ));
            }
            (NodeKind::Symlink, None, Some(target))
        }
        FileKind::Other => {
            return Err(FsError::new(
                FsErrorCode::WrongKind,
                "turn snapshot cannot capture a socket, device or pipe",
            )
            .with_path(path))
        }
    };
    // From the project's folder down again: what was read is what the path names now.
    let after = filesystem
        .metadata(path)?
        .ok_or_else(|| FsError::stale_baseline(path, "path disappeared during turn capture"))?;
    if !meta.matches(&file_meta(&after)) {
        return Err(FsError::stale_baseline(path, "path changed during turn snapshot capture"));
    }
    #[cfg(unix)]
    let unix_mode = {
        use cap_std::fs::PermissionsExt;
        Some(metadata.permissions().mode() & 0o7777)
    };
    #[cfg(not(unix))]
    let unix_mode = None;
    let symlink_directory = crate::capability::is_directory_link(&metadata);
    Ok(Some(Node {
        kind,
        blob,
        target,
        read_only: meta.read_only,
        executable: meta.executable,
        unix_mode,
        symlink_directory,
    }))
}

#[derive(Clone)]
struct Rule {
    glob: Glob,
    negated: bool,
    directory_only: bool,
}

struct Walker<'a> {
    filesystem: &'a WorkspaceFs,
    blobs: &'a BlobStore,
    limits: &'a FsLimits,
    scope: &'a [PathBuf],
    /// n11696: false walks outside the zone only through the zone's own
    /// folders and stamps nothing there.
    watch_outside: bool,
    visited: &'a mut usize,
    budget: &'a mut CaptureBudget,
    tree: &'a mut Tree,
    stamps: &'a mut Stamps,
    /// The files of the snapshot, read once the walk has found them all.
    files: Vec<PathBuf>,
}

impl Walker<'_> {
    fn walk(&mut self, rel: &Path, inherited: &[Rule]) -> FsResult<()> {
        let (filesystem, limits) = (self.filesystem, self.limits);
        limits.check_depth(rel.components().count())?;
        let mut rules = inherited.to_vec();
        let found = filesystem.entries(rel)?;
        if found.iter().any(|(name, _)| name.eq_ignore_ascii_case(".gitignore")) {
            load_rules(filesystem, &rel.join(".gitignore"), rel, &mut rules, limits)?;
        }
        let mut entries = Vec::new();
        for (name, plain) in found {
            *self.visited += 1;
            if *self.visited > limits.max_walk_entries {
                return Err(FsError::limit_exceeded("turn snapshot exceeds the workspace entry limit"));
            }
            if name != ".git" && !is_internal_path(&rel.join(&name)) {
                entries.push((name, plain));
            }
        }
        for (name, plain) in entries {
            if self.budget.stop.as_ref().is_some_and(|stop| stop.load(std::sync::atomic::Ordering::Acquire)) {
                return Err(FsError::limit_exceeded("a turn began in the folder being prepared"));
            }
            if self.budget.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                return Err(FsError::limit_exceeded(TIME_LIMIT));
            }
            let child = rel.join(name);
            let text = portable(&child)?;
            let path = &child;
            let ignored = |is_directory: bool| {
                rules
                    .iter()
                    .rev()
                    .find(|rule| (!rule.directory_only || is_directory) && rule.glob.is_match(&text))
                    .is_some_and(|rule| !rule.negated)
            };
            // A plain file of a whole folder is only listed here: `read_files` asks for its size
            // and time, and leaves it out if something else took its place meanwhile.
            if plain && self.scope.is_empty() {
                if !ignored(false) {
                    self.files.push(child);
                }
                continue;
            }
            let meta = filesystem
                .metadata(path)?
                .map(|metadata| file_meta(&metadata))
                .unwrap_or(crate::meta::FileMeta::ABSENT);
            if meta.kind == FileKind::Absent {
                if in_scope(&child, self.scope) {
                    self.budget.volatile.insert(child);
                }
                continue;
            }
            let is_directory = meta.kind == FileKind::Directory;
            if ignored(is_directory) {
                continue;
            }
            // n10-G2b: outside the zone, a file is only stamped and a folder
            // only walked through; nothing is read or kept for undo.
            if !in_scope(&child, self.scope) {
                let above_zone = || self.scope.iter().any(|zone| path_starts_with(zone, &child));
                if !self.watch_outside && !(is_directory && above_zone()) {
                    continue;
                }
                if is_directory {
                    match self.walk(&child, &rules) {
                        Err(error) if volatile_error(&error) => {
                            self.stamps.retain(|p, _| !p.starts_with(&child));
                            if self.tree.keys().chain(&self.files).any(|p| p.starts_with(&child)) {
                                self.drop_below(&child);
                                self.budget.volatile.insert(child);
                            }
                        }
                        result => result?,
                    }
                } else {
                    self.stamps.insert(child, (meta.size, meta.modified_ms));
                }
                continue;
            }
            if meta.kind == FileKind::File {
                self.files.push(child);
                continue;
            }
            let node = match read_node_with_budget(filesystem, path, self.blobs, limits, self.budget) {
                Ok(Some(node)) => node,
                Ok(None) => {
                    self.budget.volatile.insert(child);
                    continue;
                }
                Err(error) if volatile_error(&error) => {
                    self.budget.volatile.insert(child);
                    continue;
                }
                Err(error) => return Err(error),
            };
            let directory_node = node.kind == NodeKind::Directory;
            self.tree.insert(child.clone(), node);
            if directory_node {
                match self.walk(&child, &rules) {
                    Err(error) if volatile_error(&error) => {
                        self.drop_below(&child);
                        self.budget.volatile.insert(child);
                    }
                    result => result?,
                }
            }
        }
        Ok(())
    }
    fn drop_below(&mut self, folder: &Path) {
        self.tree.retain(|p, _| !p.starts_with(folder));
        self.files.retain(|p| !p.starts_with(folder));
    }
}

fn portable(path: &Path) -> FsResult<String> {
    path.to_str()
        .map(|text| text.replace(std::path::MAIN_SEPARATOR, "/"))
        .ok_or_else(|| FsError::invalid_path(path, "turn paths must be UTF-8"))
}

fn load_rules(
    filesystem: &WorkspaceFs,
    path: &Path,
    base: &Path,
    rules: &mut Vec<Rule>,
    limits: &FsLimits,
) -> FsResult<()> {
    let meta = filesystem
        .metadata(path)?
        .map(|metadata| file_meta(&metadata))
        .unwrap_or(crate::meta::FileMeta::ABSENT);
    // A symlink named .gitignore is a link in the manifest, never a rule file to follow.
    if meta.kind != FileKind::File {
        return Ok(());
    }
    if meta.size > 1024 * 1024 || meta.size > limits.max_file_bytes {
        return Err(FsError::limit_exceeded("turn .gitignore exceeds 1 MiB").with_path(path));
    }
    let mut bytes = Vec::new();
    filesystem
        .open_file(path)?
        .take(1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| crate::capability::io_error(error, path))?;
    if bytes.len() > 1024 * 1024 {
        return Err(FsError::limit_exceeded("turn .gitignore grew beyond 1 MiB").with_path(path));
    }
    let text = std::str::from_utf8(&bytes)
        .map_err(|_| FsError::invalid_path(path, "turn .gitignore must be UTF-8"))?
        .trim_start_matches('\u{feff}');
    let base = portable(base)?;
    for line in text.lines() {
        let line = trim_trailing_spaces(line.strip_suffix('\r').unwrap_or(line));
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if rules.len() >= 16_384 {
            return Err(
                FsError::limit_exceeded("turn ignore rule count exceeds 16384").with_path(path)
            );
        }
        let (negated, body) = line.strip_prefix('!').map_or((false, line), |rest| (true, rest));
        let (directory_only, body) =
            body.strip_suffix('/').map_or((false, body), |rest| (true, rest));
        let anchored = body.contains('/');
        let body = body.strip_prefix('/').unwrap_or(body);
        if body.is_empty() {
            continue;
        }
        let translated = translate(body);
        let pattern = if anchored { translated } else { format!("**/{translated}") };
        let pattern =
            if base.is_empty() { pattern } else { format!("{}/{pattern}", escape_literal(&base)) };
        let glob = compile_glob(
            &pattern,
            &GlobOptions { allow_leading_dot: true, ..GlobOptions::default() },
            &TextLimits::DEFAULT,
        )
        .map_err(|error| {
            FsError::invalid_path(
                path,
                format!("cannot interpret turn ignore rule {line:?}: {}", error.detail),
            )
        })?;
        rules.push(Rule { glob, negated, directory_only });
    }
    Ok(())
}

fn escape_literal(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        if matches!(ch, '*' | '?' | '[' | ']' | '{' | '}' | ',' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn trim_trailing_spaces(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut last_space = None;
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b' ' => {
                last_space.get_or_insert(index);
                index += 1;
            }
            b'\\' => {
                last_space = None;
                index += 2;
            }
            _ => {
                last_space = None;
                index += 1;
            }
        }
    }
    last_space.map_or(line, |at| &line[..at])
}

fn translate(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut index = 0;
    let mut in_class = false;
    while index < chars.len() {
        match chars[index] {
            '\\' => {
                out.push('\\');
                index += 1;
                if let Some(ch) = chars.get(index) {
                    out.push(*ch);
                }
            }
            '[' if in_class && chars.get(index + 1) == Some(&':') => {
                if let Some(end) = chars[index + 2..].windows(2).position(|part| part == [':', ']'])
                {
                    let class: String = chars[index + 2..index + 2 + end].iter().collect();
                    let expansion = match class.as_str() {
                        "alnum" => Some("A-Za-z0-9"),
                        "alpha" => Some("A-Za-z"),
                        "blank" => Some(" \t"),
                        "cntrl" => Some("\u{0}-\u{1f}\u{7f}"),
                        "digit" => Some("0-9"),
                        "graph" => Some("!-~"),
                        "lower" => Some("a-z"),
                        "print" => Some(" -~"),
                        "punct" => Some("!-\\/:-@\\[-`{-~"),
                        "space" => Some(" \t\n\r\u{b}\u{c}"),
                        "upper" => Some("A-Z"),
                        "xdigit" => Some("A-Fa-f0-9"),
                        _ => None,
                    };
                    if let Some(expansion) = expansion {
                        out.push_str(expansion);
                        index += end + 3;
                    } else {
                        out.push('[');
                    }
                } else {
                    out.push('[');
                }
            }
            '[' => {
                in_class = true;
                out.push('[');
            }
            ']' => {
                in_class = false;
                out.push(']');
            }
            '*' if !in_class => {
                let start = index;
                while chars.get(index + 1) == Some(&'*') {
                    index += 1;
                }
                let whole_segment = (start == 0 || chars[start - 1] == '/')
                    && (index + 1 == chars.len() || chars[index + 1] == '/');
                out.push('*');
                if index > start && whole_segment {
                    out.push('*');
                }
            }
            ch @ ('{' | '}' | ',') if !in_class => {
                out.push('\\');
                out.push(ch);
            }
            ch => out.push(ch),
        }
        index += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    struct Fixture {
        base: PathBuf,
        root: PathBuf,
        blobs: BlobStore,
    }
    impl Fixture {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!(
                "cv-turn-tree-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let root = base.join("workspace");
            fs::create_dir_all(&root).unwrap();
            let blobs = BlobStore::open(&base.join("state/blobs")).unwrap();
            Self { base, root, blobs }
        }
        fn write(&self, path: &str, bytes: impl AsRef<[u8]>) {
            let path = self.root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        }
        fn tree(&self) -> Tree {
            capture(&self.root, &self.blobs, &FsLimits::DEFAULT).unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    #[test]
    fn a_capture_past_its_deadline_stops_instead_of_walking_on() {
        let fixture = Fixture::new();
        fixture.write("a.txt", "a");
        let filesystem = WorkspaceFs::open(&fixture.root).unwrap();
        let limits = FsLimits::DEFAULT;
        let (late, disk_exhausted) = capture_fs_with_budget_status(&filesystem, &fixture.blobs, &limits, Some(Instant::now()));
        assert_eq!(late.unwrap_err().code, FsErrorCode::LimitExceeded);
        assert!(!disk_exhausted, "a timed-out capture must not retire history and walk again");
        let far = Instant::now() + Duration::from_secs(60);
        let (timely, _) = capture_fs_with_budget_status(&filesystem, &fixture.blobs, &limits, Some(far));
        assert_eq!(timely.unwrap().0.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn prior_path_check_cannot_authorize_capturing_a_later_outside_parent() {
        let fixture = Fixture::new();
        fixture.write("parent/file", b"inside original");
        let outside = fixture.base.join("outside");
        fs::create_dir(&outside).unwrap();
        let secret = b"outside content must never enter a snapshot";
        fs::write(outside.join("file"), secret).unwrap();
        let checked =
            crate::recovery::replay::checked_path(&fixture.root, Path::new("parent/file")).unwrap();
        fs::rename(fixture.root.join("parent"), fixture.root.join("parked")).unwrap();
        std::os::unix::fs::symlink(&outside, fixture.root.join("parent")).unwrap();
        let result = read_node(
            &WorkspaceFs::open(&fixture.root).unwrap(),
            &checked,
            &fixture.blobs,
            &FsLimits::DEFAULT,
        );
        assert!(
            !fixture.blobs.has(&crate::meta::hash_bytes(secret)),
            "outside contents leaked into the durable blob store"
        );
        assert!(result.is_err(), "a swapped outside parent must be refused");
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_parent_symlink_swaps_never_capture_outside_bytes() {
        use std::os::unix::fs::symlink;
        use std::sync::{atomic::AtomicBool, Arc};
        let fixture = Fixture::new();
        fixture.write("slot/visible.bin", vec![b'i'; 64 * 1024]);
        let outside = fixture.base.join("outside");
        fs::create_dir(&outside).unwrap();
        let secret = vec![b's'; 64 * 1024];
        fs::write(outside.join("visible.bin"), &secret).unwrap();
        fs::write(outside.join(".gitignore"), "unique-outside-rule\n").unwrap();
        let forbidden = crate::meta::hash_bytes(&secret);
        let running = Arc::new(AtomicBool::new(true));
        let writer_running = running.clone();
        let root = fixture.root.clone();
        let writer = std::thread::spawn(move || {
            let slot = root.join("slot");
            let parked = root.join("parked");
            while writer_running.load(Ordering::Acquire) {
                fs::rename(&slot, &parked).unwrap();
                symlink(&outside, &slot).unwrap();
                for _ in 0..8 {
                    std::thread::yield_now();
                }
                fs::remove_file(&slot).unwrap();
                fs::rename(&parked, &slot).unwrap();
                std::thread::yield_now();
            }
        });
        let mut escaped = false;
        for _ in 0..2000 {
            let _ = capture(&fixture.root, &fixture.blobs, &FsLimits::DEFAULT);
            if fixture.blobs.has(&forbidden) {
                escaped = true;
                break;
            }
        }
        running.store(false, Ordering::Release);
        writer.join().unwrap();
        assert!(!escaped, "capture followed a swapped parent into outside bytes");
    }

    #[test]
    fn captures_non_git_untracked_binary_and_unicode_names() {
        let fixture = Fixture::new();
        fixture.write("șir cu spații/Înainte.bin", [0, 255, 13, 0, 128]);
        fixture.write("untracked.txt", b"untracked");
        fixture.write(".git/objects/skip", b"git internals");
        let tree = fixture.tree();
        assert_eq!(tree.len(), 3);
        let file = &tree[Path::new("șir cu spații/Înainte.bin")];
        assert_eq!(file.kind, NodeKind::File);
        assert_eq!(
            fixture.blobs.get_bytes(file.blob.as_ref().unwrap(), &FsLimits::DEFAULT).unwrap(),
            [0, 255, 13, 0, 128]
        );
        assert!(!tree.keys().any(|path| path.starts_with(".git")));
    }

    #[test]
    fn excludes_reserved_root_creator_metadata_but_keeps_nested_creator_folders() {
        let fixture = Fixture::new();
        fixture.write(".creator/journal.bin", b"journal-before");
        fixture.write(".creator/transactions/active.json", b"before");
        fixture.write("nested/.creator/ordinary.bin", b"project content");
        let before = fixture.tree();
        assert!(
            !before.keys().any(|path| path.starts_with(".creator")),
            "a turn must not capture its workspace's own mutation journal"
        );
        assert!(before.contains_key(Path::new("nested/.creator/ordinary.bin")));
        fixture.write(".creator/journal.bin", b"journal-after");
        fixture.write(".creator/transactions/active.json", b"after");
        assert_eq!(
            fixture.tree(),
            before,
            "internal transaction metadata must not become an agent turn change"
        );
    }

    #[test]
    fn ignores_nested_rules_and_reincludes_only_under_visible_parents() {
        let fixture = Fixture::new();
        fixture.write(".gitignore", "*.log\n!keep.log\n/root-only.txt\nbuild/\n!build/keep.txt\n");
        fixture.write("drop.log", "ignored");
        fixture.write("keep.log", "kept");
        fixture.write("root-only.txt", "ignored");
        fixture.write("nested/root-only.txt", "kept");
        fixture.write("nested/.gitignore", "*.tmp\n!keep.tmp\n");
        fixture.write("nested/drop.tmp", "ignored");
        fixture.write("nested/keep.tmp", "kept");
        fixture.write("nested/drop.log", "ignored");
        fixture.write("build/keep.txt", "ignored parent");
        let tree = fixture.tree();
        for path in [
            "keep.log",
            "nested/root-only.txt",
            "nested/keep.tmp",
            ".gitignore",
            "nested/.gitignore",
        ] {
            assert!(tree.contains_key(Path::new(path)), "missing {path}");
        }
        for path in [
            "drop.log",
            "root-only.txt",
            "nested/drop.tmp",
            "nested/drop.log",
            "build",
            "build/keep.txt",
        ] {
            assert!(!tree.contains_key(Path::new(path)), "unexpected {path}");
        }
    }

    #[test]
    fn gitignore_globs_are_literal_for_braces_and_support_double_star_and_escapes() {
        let fixture = Fixture::new();
        fixture
            .write(".gitignore", "**/cache/*.tmp\n\\#secret\n\\!secret\nfile{a,b}.txt\nspace\\ \n");
        for name in [
            "cache/a.tmp",
            "src/cache/b.tmp",
            "#secret",
            "!secret",
            "file{a,b}.txt",
            "space ",
            "filea.txt",
            "cache/keep.txt",
        ] {
            fixture.write(name, name);
        }
        let tree = fixture.tree();
        assert!(tree.contains_key(Path::new("filea.txt")));
        assert!(tree.contains_key(Path::new("cache/keep.txt")));
        for path in
            ["cache/a.tmp", "src/cache/b.tmp", "#secret", "!secret", "file{a,b}.txt", "space "]
        {
            assert!(!tree.contains_key(Path::new(path)), "unexpected {path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn records_symlinks_without_reading_their_targets_or_rule_files() {
        use std::os::unix::fs::symlink;
        let fixture = Fixture::new();
        fs::write(fixture.base.join("outside"), "*\n").unwrap();
        symlink(fixture.base.join("outside"), fixture.root.join(".gitignore")).unwrap();
        symlink("../outside", fixture.root.join("link")).unwrap();
        symlink(&fixture.base, fixture.root.join("outside-dir")).unwrap();
        fixture.write("visible.txt", "visible");
        let tree = fixture.tree();
        assert_eq!(tree.len(), 4);
        assert!(tree.contains_key(Path::new("visible.txt")));
        assert_eq!(tree[Path::new("link")].target, Some(PathBuf::from("../outside")));
        assert_eq!(tree[Path::new("outside-dir")].kind, NodeKind::Symlink);
    }

    #[test]
    fn gitignore_wildcards_include_dotfiles_and_posix_classes() {
        let fixture = Fixture::new();
        fixture.write(".gitignore", "*.secret\n[[:digit:]].tmp\n");
        fixture.write(".token.secret", "ignored");
        fixture.write("7.tmp", "ignored");
        fixture.write("d.tmp", "kept");
        let tree = fixture.tree();
        assert!(!tree.contains_key(Path::new(".token.secret")));
        assert!(!tree.contains_key(Path::new("7.tmp")));
        assert!(tree.contains_key(Path::new("d.tmp")));
    }

    #[cfg(unix)]
    #[test]
    fn captures_complete_unix_modes_without_equating_distinct_group_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = Fixture::new();
        fixture.write("mode.bin", b"same");
        let path = fixture.root.join("mode.bin");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let before = read_node(
            &WorkspaceFs::open(&fixture.root).unwrap(),
            &path,
            &fixture.blobs,
            &FsLimits::DEFAULT,
        )
        .unwrap()
        .unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let after = read_node(
            &WorkspaceFs::open(&fixture.root).unwrap(),
            &path,
            &fixture.blobs,
            &FsLimits::DEFAULT,
        )
        .unwrap()
        .unwrap();
        assert_ne!(before, after, "a group permission edit must be recorded");
        let value = serde_json::to_value(&before).unwrap();
        assert_eq!(value["unixMode"], 0o640);
        assert_eq!(value["symlinkDirectory"], false);
    }

    #[cfg(windows)]
    #[test]
    fn captures_directory_symlink_kind_even_when_target_is_missing() {
        let fixture = Fixture::new();
        let link = fixture.root.join("dangling directory link");
        std::os::windows::fs::symlink_dir("missing directory", &link).unwrap();
        let node = read_node(
            &WorkspaceFs::open(&fixture.root).unwrap(),
            &link,
            &fixture.blobs,
            &FsLimits::DEFAULT,
        )
        .unwrap()
        .unwrap();
        assert_eq!(serde_json::to_value(&node).unwrap()["symlinkDirectory"], true);
    }

    #[test]
    fn node_content_equality_does_not_depend_on_modification_time() {
        let fixture = Fixture::new();
        fixture.write("a.txt", "same");
        let before = read_node(
            &WorkspaceFs::open(&fixture.root).unwrap(),
            &fixture.root.join("a.txt"),
            &fixture.blobs,
            &FsLimits::DEFAULT,
        )
        .unwrap();
        fs::File::options()
            .write(true)
            .open(fixture.root.join("a.txt"))
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH))
            .unwrap();
        let after = read_node(
            &WorkspaceFs::open(&fixture.root).unwrap(),
            &fixture.root.join("a.txt"),
            &fixture.blobs,
            &FsLimits::DEFAULT,
        )
        .unwrap();
        assert_eq!(before, after);
        assert_eq!(
            read_node(
                &WorkspaceFs::open(&fixture.root).unwrap(),
                &fixture.root.join("absent"),
                &fixture.blobs,
                &FsLimits::DEFAULT
            )
            .unwrap(),
            None
        );
    }

    #[test]
    fn capture_refuses_before_new_blob_bytes_exceed_budget_and_deduplicates() {
        let fixture = Fixture::new();
        fixture.write("a", "same");
        fixture.write("b", "same");
        let limits = FsLimits { max_blob_store_bytes: 4, ..FsLimits::DEFAULT };
        capture(&fixture.root, &fixture.blobs, &limits).unwrap();
        assert_eq!(fixture.blobs.size_bytes().unwrap(), 4);
        fixture.write("c", "different");
        let error = capture(&fixture.root, &fixture.blobs, &limits).unwrap_err();
        assert_eq!(error.code, crate::FsErrorCode::LimitExceeded);
        assert_eq!(
            fixture.blobs.size_bytes().unwrap(),
            4,
            "must refuse before copying the excess bytes"
        );
    }

    #[test]
    fn bounds_the_number_of_entries_before_capturing_more() {
        let fixture = Fixture::new();
        fixture.write("a", "a");
        fixture.write("b", "b");
        let limits = FsLimits { max_walk_entries: 1, ..FsLimits::DEFAULT };
        let error = capture(&fixture.root, &fixture.blobs, &limits).unwrap_err();
        assert_eq!(error.code, crate::FsErrorCode::LimitExceeded);
    }
}
